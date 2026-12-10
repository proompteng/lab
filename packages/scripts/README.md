# @proompteng/scripts

Utility Bun/TypeScript scripts that automate common platform workflows. Use `bun run <path-to-script>`.

## Prerequisites

- Bun 1.4.2 (matches repo toolchain)
- Prometheus `promtool` 3.5.0 on `PATH` (or `PROMTOOL` set to its executable) for real Bayn alert-rule evaluation;
  CI installs the checksum-pinned standalone release tool
- Grafana Alloy 1.22.0 on `PATH` (or `ALLOY` set to its executable) for the native Bayn log-processing fixtures
- Grafana Alloy 1.22.0 on `PATH` (or `ALLOY` set to its executable) for native Bayn RGW receipt filtering;
  CI installs the checksum-pinned release matching the deployed collector
- Required CLIs noted per script available on `PATH`
- Authenticated GitHub CLI (`gh auth status`) for GitHub integrations
- Kubernetes/Argo credentials when triggering infrastructure workflows

## Available scripts

| Script                                                | Description                                                                                                                                                                                                                                                                                                        | Required CLIs                      | Example                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/codex/notify-to-loki.ts`                         | Sends Codex notify payloads (including full assistant text) to Loki via the push API.                                                                                                                                                                                                                              | `bun`                              | `bun run packages/scripts/src/codex/notify-to-loki.ts --stdin`                                                                    |
| `src/codex/copy-auth-to-kubevirt-vm.ts`               | Copies local Codex auth.json into a KubeVirt VM via virtctl + SSH.                                                                                                                                                                                                                                                 | `virtctl`, `ssh`                   | `bun run packages/scripts/src/codex/copy-auth-to-kubevirt-vm.ts`                                                                  |
| `src/tailscale/generate-ryzen-extension-service.ts`   | Renders the Ryzen Talos Tailscale ExtensionServiceConfig from the template using the default auth key path `op://infra/tailscale auth key/authkey`.                                                                                                                                                                | `op`                               | `bun run packages/scripts/src/tailscale/generate-ryzen-extension-service.ts`                                                      |
| `src/tailscale/generate-ampone-extension-service.ts`  | Renders the AmpereOne Talos Tailscale ExtensionServiceConfig from the template using the default auth key path `op://infra/tailscale auth key/authkey`.                                                                                                                                                            | `op`                               | `bun run packages/scripts/src/tailscale/generate-ampone-extension-service.ts`                                                     |
| `src/tailscale/generate-altra-extension-service.ts`   | Renders the altra Talos Tailscale ExtensionServiceConfig from the template using the default auth key path `op://infra/tailscale auth key/authkey`.                                                                                                                                                                | `op`                               | `bun run packages/scripts/src/tailscale/generate-altra-extension-service.ts`                                                      |
| `src/tailscale/generate-turin-extension-service.ts`   | Renders the Turin Talos Tailscale ExtensionServiceConfig from the template using the default auth key path `op://infra/tailscale auth key/authkey`.                                                                                                                                                                | `op`                               | `bun run packages/scripts/src/tailscale/generate-turin-extension-service.ts`                                                      |
| `src/workers/build-image.ts`                          | Builds and pushes the workers codex tools image.                                                                                                                                                                                                                                                                   | `docker`                           | `bun run packages/scripts/src/workers/build-image.ts [tag]`                                                                       |
| `src/bonjour/build-image.ts`                          | Builds and pushes the Bonjour Docker image.                                                                                                                                                                                                                                                                        | `docker`                           | `bun run packages/scripts/src/bonjour/build-image.ts [tag]`                                                                       |
| `src/jangar/build-image.ts`                           | Builds and pushes the `lab/jangar` Bun worker image using the jangar Dockerfile.                                                                                                                                                                                                                                   | `docker`                           | `bun run packages/scripts/src/jangar/build-image.ts`                                                                              |
| `src/jangar/deploy-service.ts`                        | Local/isolated-development helper that builds the jangar image and applies a local service. It is not the production promotion path; production images go through Kargo.                                                                                                                                           | `docker`, `kubectl`                | `bun run packages/scripts/src/jangar/deploy-service.ts`                                                                           |
| `src/atlas/rebuild.ts`                                | Starts one authoritative `main`-tree Atlas reconciliation through Bumba/Temporal and waits for its terminal result.                                                                                                                                                                                                | `bun`, Temporal access             | `bun run atlas:rebuild --repository proompteng/lab --ref main`                                                                    |
| `src/atlas/verify.ts`                                 | Fails closed unless Git, every eligible blob, the existing Atlas schema, search, source preview, cancellation, and latency gates agree.                                                                                                                                                                            | `bun`, `git`, PostgreSQL access    | `bun run atlas:verify --database-url "$DATABASE_URL" --base-url "$ATLAS_BASE_URL"`                                                |
| `src/jangar/generate-codex-auth-sealed-secret.ts`     | Seals local Codex `auth.json` into `argocd/applications/jangar/codex-auth-sealedsecret.yaml` for GitOps mount into Jangar pods.                                                                                                                                                                                    | `kubectl`, `kubeseal`              | `bun run packages/scripts/src/jangar/generate-codex-auth-sealed-secret.ts`                                                        |
| `src/symphony/generate-codex-auth-sealed-secret.ts`   | Seals a Codex API-key auth payload into a SealedSecret manifest for a Symphony instance.                                                                                                                                                                                                                           | `kubectl`, `kubeseal`              | `bun run packages/scripts/src/symphony/generate-codex-auth-sealed-secret.ts --namespace jangar --secret-name codex-auth-symphony` |
| `src/agents/deploy-service.ts`                        | Local/isolated-development helper for building and applying Agents images. It is not the production promotion path; production images go through Kargo.                                                                                                                                                            | `docker`, `kubectl`                | `bun run packages/scripts/src/agents/deploy-service.ts`                                                                           |
| `src/froussard/deploy-service.ts`                     | Local/isolated-development helper for building and applying Froussard. It is not the production promotion path; production images go through Kargo.                                                                                                                                                                | `docker`, `kubectl`                | `bun run packages/scripts/src/froussard/deploy-service.ts`                                                                        |
| `src/froussard/reseal-secrets.ts`                     | Reseals the Froussard GitHub, Discord, and dedicated Linear webhook-verification SealedSecrets using 1Password inputs and the cluster controller.                                                                                                                                                                  | `op`, `kubeseal`                   | `bun run packages/scripts/src/froussard/reseal-secrets.ts`                                                                        |
| `src/facteur/build-image.ts`                          | Builds the Facteur container image and pushes to the configured registry.                                                                                                                                                                                                                                          | `docker`/`podman`                  | `bun run packages/scripts/src/facteur/build-image.ts`                                                                             |
| `src/facteur/deploy-service.ts`                       | Local/isolated-development helper for building and applying Facteur. It is not the production promotion path; production images go through Kargo.                                                                                                                                                                  | `kubectl`, `kn`, `docker`/`podman` | `bun run build:facteur` (or direct `bun run …/deploy-service.ts`)                                                                 |
| `src/facteur/reseal-secrets.ts`                       | Reseals Facteur SealedSecrets with the current cluster certs.                                                                                                                                                                                                                                                      | `kubectl`, `openssl`, `kubeseal`   | `bun run packages/scripts/src/facteur/reseal-secrets.ts`                                                                          |
| `src/facteur/run-consumer.ts`                         | Launches the Facteur Kafka consumer locally for manual verification.                                                                                                                                                                                                                                               | `docker`/`podman` (for build)      | `bun run packages/scripts/src/facteur/run-consumer.ts`                                                                            |
| `src/kafka/verify-nvme-migration.ts`                  | Captures and compares a read-only Kafka same-cluster NVMe migration baseline: all topics and offsets, group commits, KRaft identities/quorum, PVC-to-NVMe evidence, record range hashes, and copied-phase receipt manifests.                                                                                       | `kubectl`                          | `bun run packages/scripts/src/kafka/verify-nvme-migration.ts --mode capture --context galactic-tailscale --output baseline.json`  |
| `src/torghut/deploy-agentruns.ts`                     | Applies the Torghut AgentRun rollout manifests (`argocd/applications/agents/torghut-agentruns.yaml`) to the `agents` namespace.                                                                                                                                                                                    | `kubectl`                          | `bun run packages/scripts/src/torghut/deploy-agentruns.ts [--dry-run] [--no-apply]`                                               |
| `src/torghut/storage-stability-gate.ts`               | Collects a read-only 30-minute clean observation window from Talos, Ceph/current SMART health, Kafka, Torghut and Jangar PostgreSQL, Argo CD, and contained Torghut write workloads; exits non-zero unless current storage, quorum, durability, WAL budgets, and runtime evidence prove staged activation is safe. | `kubectl`, `talosctl`              | `bun run gate:torghut-storage-stability --observation-start 2026-07-15T11:00:00Z --output json`                                   |
| `src/torghut/generate-whitepaper-replay-workflows.ts` | Fetches closed whitepaper issues from GitHub, deduplicates them by source PDF, writes one direct-intake payload per unique paper under `docs/whitepapers/replay-workflows/`, and can optionally POST them to Torghut.                                                                                              | `gh`                               | `bun run whitepapers:replay --post --base-url http://localhost:8181`                                                              |

## Agents collective knowledge

`src/agents/emit-knowledge-delta.ts` emits or checks a canonical proposal pinned to the verified checkout's Git SHA.
`src/agents/curate-ontology-deltas.ts` validates the selected proposals against an in-memory copy of the Agents schema
and updates the Git bundle only with `--mode write`. Follow the [collective knowledge workflow](../../docs/agents/collective-knowledge-workflow.md).

## Registry maintenance

The Python 3.14 controller `src/registry/run.py` runs one cleanup worker inside the existing registry Pod.
It refreshes the explicit workload and retained Kargo protections before the worker closes HAProxy's write gate.
Reads stay available. The worker drains accepted uploads, validates and quarantines eligible data within four minutes,
then reopens uploads before physical deletion. Cleanup creates no helper Pods, patches no workloads or Argo resources,
and preserves the existing claim. Persistent version 3 receipts allow an interrupted purge to resume.

Follow the [cleanup runbook](../../docs/registry/manual-garbage-collection.md).
Run `bun test packages/scripts/src/registry/__tests__/cleanup.test.ts` for retention, graph, protection and worker-stop
regressions. The scoped `registry-cleanup` CI workflow also runs the real HAProxy upload-budget, fencing and failure tests.

## Production image delivery

Scripts that build or apply a service are not a production release mechanism. Merge source to `main`, let the owning
build workflow publish the immutable image, then inspect Kargo's owning `<project>-release` Warehouse/Freight/Stage and the Argo
Application in `argocd`. Kargo writes the exact digest and build/provenance metadata to `kargo/<stage>` and Argo
syncs that branch; no script, SHA bump, deployment PR, release branch, Image Updater, or manual `kubectl apply` is part
of the normal path. See
[`docs/release-automation.md`](../../docs/release-automation.md) for enrollment, evidence, and recovery.

## CI input selection

`src/ci/affected-inputs.ts` runs through `.github/actions/affected-inputs` before expensive Bun service and image jobs.
Each target declares its installed workspaces and source paths. The planner compares PR merge-base and head lockfiles,
following dependencies, optional dependencies, peers, and linked workspaces. An unrelated workspace manifest or lockfile
change skips the target. Changes to its resolved packages, integrity, shared source, or build configuration still run it.
Unsupported lockfiles and unresolved required dependencies fail the planner instead of silently skipping validation.
An optional `only-paths` list requires a nonempty PR diff in which every path matches, including both sides of
moves. It checks the raw paths before dependency or workspace filtering and is false for non-PR events.

The [root PR workflow](../../.github/workflows/pull-request.yml) evaluates Bumba, Froussard, Jangar, Ofz, Oirat,
and Signal Publisher together on its existing planner runner. It calls only affected services, and `ci-pr`
rejects missing decisions or unsuccessful selected checks. Merge groups still run their full validation set.
The separate product image workflow starts on PRs only for candidate App dependency-closure inputs; source-only
changes stay with the owning application validators.

Main push workflows that watch the root lockfile use `dependency-aware-push` to compare the before and head revisions.
GitHub's path filters still wake the planner for `bun.lock`, but unrelated changes do not schedule tests, native builds,
or publishes. Co-built images use the same source paths and Bun workspace union even when only one member
uses Bun: Landing drives the Ofz/Tengri/Nanoagent/Proompteng cohort, and Signal Publisher drives the Torghut cohort.
Publication slots are shared only after selection so unrelated pushes cannot displace a pending publish.
Bayn retains its comparison against the last verified cohort. Manual selection retains each workflow's existing controls.

The Agents Kind smoke test resolves unaffected control-plane and controller images from one fetched `kargo/agents`
commit, records it as `gitops_revision`, and reads its values without changing the checkout. Kargo owns those digests.
The baseline values on `main` can reference images removed by registry retention and are not CI defaults.
Lifecycle jobs use the slim `agents-smoke-runner` image. Local smoke builds it from the checkout. Published smoke
uses the digest for `agents-smoke-runner:sha-<promoted source SHA>` and builds from checkout only if the registry
confirms the tag is absent. The smoke image is published separately from the four-image Kargo receipt. CI still
verifies the full toolchain in a fresh Pod when the plan selects a local production runner build.

Ofz, Tengri, Nanoagent, and Proompteng images build only from `main`. PRs retain source, authorization,
database, browser, and editor validation without rebuilding up to eight platform images or exporting unused KVM archives.
Pushes to `main` retain coordinated image publication and native KVM qualification on both architectures.
Bayn also publishes images only from `main`. PRs limited to offline Bayn tools or documentation use the fast tier:
lint, type checks, and tools unit tests without disposable services. Full-tier inputs include Bayn source (including
tests), migrations, Bayn workflows and their shared workflow/action, and the integration drivers and runtime inputs
stored under tools and docs. Mixed PRs are not eligible for the fast tier. Bayn GitOps changes select PR contracts
and keep root manifest validation; the PostgreSQL monitoring ConfigMap and shared ClickHouse archive DDL also select
the integration suites that execute those inputs. Formal verification and GEPA are selected independently for their
proof/conformance and strategy/prompt inputs. The same `Bayn release gate` requires success for every selected job
and a skip for every unselected job. Merge groups, dispatches, and release callers always run every suite.
See the [Bayn test-suite audit](../../docs/bayn/test-suite-audit-2026-11-27.md) for coverage and fixtures.
Replay image and execution acceptance share one hosted job and Nix environment, including dependency boundaries.
The inference ledger group owns the native equity-short regression with and without TigerBeetle, so the PostgreSQL
matrix does not repeat the PostgreSQL-only case.
Changes to CI runners, timing inputs, metadata checks and Bayn validation scripts do not publish images or reactivate
the controller. Runtime compiler tools retain main-branch publication.
Ofz, Tengri, and Nanoagent source validation uses GitHub-hosted runners; native image and KVM jobs retain the cluster
runners.

Changes to CI planning code, its action, or its tests run `packages-scripts` validation without forcing every
service build. Real service, image-input, and dependency changes in the same PR still select their consumers.

Agents CI runs the selected unit, chart/CRD, and Kind jobs in parallel once planning succeeds. Changes limited to the
chart/CRD verifier or schema extractor need only the chart/CRD job; changes to charts and Kind inputs still run smoke.
The central gate still requires the called workflow to pass, and merge groups select all suites. Kind forces a rebuild
of its shared dependency closure only when its Nix dependency inputs, installed workspace manifests or the installed
Effect patch change. Ordinary runtime edits reuse the cache; test-only edits retain the unit tier.
All workspaces pin Effect 4.1.4. The shared core patch exposes the SQL transaction
semaphore used by Bayn; Agents' publication and Kargo discovery include that installed dependency input.
A successful warm substitution does not prove a pinned fixed-output hash is current; the forced check catches drift.
The shared verifier's own changes use its behavioral regressions and App's existing two native checks. Other services
retain their native checks for dependency changes without repeating the same shared-script validation.

The root-scripts job uses the same impact router with `.github/ci/root-script-map.yml` to select owned suites.
Changes to the router or its configuration run all six suites; a Tengri NetworkPolicy change runs kube-router only.

Run the planner regressions with `bun test packages/scripts/src/ci/__tests__/affected-inputs.test.ts`.

## Testing & linting

We keep lightweight unit tests alongside scripts where feasible (see `src/codex/__tests__`). Run the following before pushing changes:

```bash
# Lint scripts
bun run --filter @proompteng/scripts lint

# Execute the full suite locally
bun test packages/scripts/
```

[Scripts CI](../../.github/workflows/scripts-ci.yml) uses Bun 1.4.3 for four isolated file workers in the existing
`lint-and-test / run` check: `bun test --isolate --randomize --parallel=4 packages/scripts/src`.
