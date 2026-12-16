# Durable AgentRun Execution Acceptance Proof & Rollout Criteria

Status: End-to-end provider-agnostic durable execution contract across Standalone, Workflow, Swarm, Managed, and
Ofz/Relay recovery paths (2026-12-14). All six empirical cross-slice integration hooks pass under
`AGENTS_DURABLE_INTEGRATION_STRICT=1` (`missing.length === 0`); all existing default non-durable `AgentRun` paths remain
unchanged and durable execution remains strictly opt-in per workload.

Docs index: [README](README.md)

Authority order follows [README](README.md#authority-order) and [docs/documentation-authority.md](../documentation-authority.md):
live GitOps state (`argocd/applications/agents/**`, `argocd/applications/restate/**`), Helm templates
(`charts/agents/templates/execution.yaml`), runtime code (`services/agents/src/server/durable-agent-run/**`,
`services/agents/src/server/relay/**`, `services/agents/src/runner/**`), and runtime readback outrank prose.

See also:

- [agentrun-creation-guide.md](agentrun-creation-guide.md) (durable `spec.runtime.config.execution: restate` contract)
- [agentrun-supervision.md](agentrun-supervision.md) (live steering and acknowledgement semantics)
- [runbooks.md](runbooks.md) and [../release-automation.md](../release-automation.md) (Kargo + Argo CD delivery and rollback)

## Scope and Architecture Boundaries

This acceptance proof covers provider-agnostic durable `AgentRun` execution reusing existing platform components:

- **Restate workflow boundary**: `AgentRunExecution` (`services/agents/src/server/durable-agent-run/workflow.ts`,
  `server.ts`, `auth.ts`, `controller-http.ts`) running in unprivileged `RestateDeployment/agents-execution`
  (`automountServiceAccountToken: false`, `enableServiceLinks: false`, enforced by
  `ValidatingAdmissionPolicy/agents-agy-ultra-workload`). Per-attempt Ed25519 Restate request identity JWTs
  (`x-restate-signature-scheme: v1`, `x-restate-jwt-v1`) are read inside `ctx.run` and verified by
  `Deployment/agents-controllers` (`Service/agents-controllers-execution:8093`) before any Kubernetes read or patch.
  **No auth material, credentials, prompts, or model text may enter the Restate journal.**
- **Workspace isolation**: one `16Gi` `ReadWriteOncePod` (`RWOP`) `Filesystem` PVC per immutable `AgentRun` UID
  (`runWorkspaceClaimName(uid)`), pinned in `status.runtimeRef.workspaceUid`, mounted only at `/workspace/lab`
  with `subPath: checkout` and `AGENTS_DURABLE_WORKSPACE=/workspace/lab`.
- **Provider adapters**: real runner contracts in `services/agents/src/runner/codex-app-server.ts` (`codex-app-server`),
  `services/agents/src/runner/agy-cli.ts` (`agy-cli` preserving the real AGY subscription/OAuth PVC path),
  `services/anypi/src/run.ts` (`anypi`), and `services/agents/scripts/codex/agent-runner.ts` (`exec`), sharing
  `prepareRunnerWorkspace` (`verifyDurableCheckout` + `.git/.agents-durable-checkout.json`), provider-neutral
  `session-recovery.ts`, `createRunnerSteering`, and `uploadOutputArtifacts`.
- **PostgreSQL checkpoint & operation durability**: `services/agents/src/durable-execution/contract.ts`,
  `services/agents/src/server/durable-agent-run/checkpoints.ts`, migration
  `20261213_agents_durable_execution_checkpoints.ts`, and `checkpoint-recovery-bridge.ts` bridging PostgreSQL
  checkpoints and SigV4 S3 verified readback into `reconcileExecution` / `controller-http.ts`.
- **Managed, Workflow, Swarm & Operation Gateway boundaries**:
  - `services/agents/src/server/durable-agent-run/managed/*` (`ManagedAgentRunExecution` on pinned
    `@restatedev/restate-sdk@1.16.5`, PostgreSQL ledger/generations/approvals, live K8s+Ofz authority verifier,
    native OpenAI-compatible & HTTP provider bridges, and RBAC-protected `/v1/agent-runs/:id/managed/*` operator routes;
    see [durable-managed-execution.md](durable-managed-execution.md)).
  - `services/agents/src/server/agents-controller/workflow-checkpoint.ts`, `workflow-reconciler.ts`, and
    `durable-agent-run/workflow-hooks.ts` (wired Restate + PostgreSQL `durable_workflow_step_checkpoints` + SigV4 S3
    readback for non-loop `runtime.type: workflow`, `execution: restate` runs; loops remain explicitly rejected).
  - `services/agents/src/swarm/{durable,durable-hooks,reconciler,resources,http}.ts` & `supporting-primitives-controller.ts`
    (wired Restate member dispatch reusing retained Swarm PVCs without allocating a second checkout, plus live
    `createSwarmDurableAssignmentLoader` in `controller-http.ts`).
  - `services/agents/src/server/agent-run-tools/*`, `services/agents/src/server/v1/runner-tools.ts`,
    `services/agents/src/server/migrations/20261214_agents_run_tool_operations.ts`,
    `services/agents/src/runner/{tools-transport,steering}.ts`, and `services/anypi/src/steering.ts` (durable AgentRun
    operation gateway mounted on `Service/agents-runner-steering:8091` under `/internal/agent-run-tools/operations*`
    reusing `STEERING_AUDIENCE`, PostgreSQL `agent_run_tool_{fences,operations}`, SigV4 S3 verified readback, and
    provider-neutral durable `steering.ack` lost-response recovery across `codex-app-server`, `agy-cli`, `exec`, and
    `anypi`).
- **Relay/Ofz & private artifact storage**: `services/ofz/src/platform/{result_store,executions,recovery_integration}.rs`,
  `services/ofz/migrations/0010_execution_result_recovery.sql`, `packages/platform-client/src/recovery.rs`,
  `services/relay/src/{connector,registered,mcp,service}.rs`, `services/agents/src/server/relay/{service,store,server,transport}.ts`,
  `services/agents/src/server/v1/{steering-auth,runner-artifacts}.ts`, `services/agents/src/artifact-storage.ts`, and
  `services/agents/src/server/retained-run-logs.ts`.
- **No stand-alone scheduler or duplicate policy database**: integration reuses existing Restate, Relay/Ofz, CNPG
  PostgreSQL, Kubernetes CRD/CAS, S3/RGW artifact storage, and typed agent APIs directly, with zero enrollment,
  account, or credential-destination changes.

## Core Integration Invariants

Across the eight-branch durable execution integration, every durable operation must satisfy:

1. **Replay identity**: `(AgentRun UID, logical step/operation ID)` uniquely identifies replayable work. A retry
   must preserve the logical operation ID rather than allocating a new one.
2. **Canonical input digest conflict detection**: canonical JSON hashing (`stableJsonStringifyForHash` + SHA-256)
   binds immutable inputs (`status.specHash`, Relay `request_hash`, and step operation digests) so payload mutation
   under the same replay identity fails closed with conflict while key-order changes remain equivalent.
3. **Live writer fencing**: writers are fenced by `workspace UID` and monotonic `attempt generation` in addition to
   Job UID, Pod UID, and RWOP PVC ownership.
4. **Resumable step result references**: resumable outputs store an opaque, access-controlled S3/RGW reference and
   SHA-256 digest (`verifiedReadback: true`). **A receipt alone cannot restore a missing body**, and corrupted
   readback bytes must fail closed.
5. **Indeterminate write safety**: never blindly repeat a write whose outcome is unknown. Control-plane and Relay
   writes must reconcile live state first (CAS markers, projection/CRD observation, `If-None-Match: *` + readback)
   or surface `Unconfirmed` / `delivered` for explicit reconciliation.
6. **Journal hygiene**: zero JWTs, bearer tokens, S3 credentials, prompts, or model outputs in Restate inputs,
   `ctx.run` results, or dispatch bodies.

## Deterministic Local Fault-Injection Suite

All tests live in `services/agents/src/server/durable-agent-run/acceptance/` and run deterministically against isolated
local fixtures (in-memory CAS Kubernetes API, local Ed25519 Restate harness, local SigV4 S3/RGW fixture, local git
repositories under `os.tmpdir()`, and real CEL `ValidatingAdmissionPolicy` evaluation). No live cluster calls or
checkout writes occur.

Run the suite locally:

```bash
cd services/agents
bunx vitest run --config vitest.config.ts src/server/durable-agent-run/
```

Run the strict cross-branch integration gate (expected to fail visibly until all sibling hooks land):

```bash
cd services/agents
AGENTS_DURABLE_INTEGRATION_STRICT=1 bunx vitest run --config vitest.config.ts src/server/durable-agent-run/acceptance/missing-hooks.test.ts
```

### Fault Matrix

| Acceptance Area | Test File | Real Contracts Exercised | Observable Effects Asserted |
| --- | --- | --- | --- |
| Two provider adapters (`codex-app-server`, `agy-cli`) | `provider-adapters-and-replacement.test.ts` | `createAgentRunReconciler`, `submitJobRun`, `prepareDurableJob`, `ensureRunWorkspace`, `sendExecution`, `createAgentRunExecution`, `createRemoteExecutionReconciler`, `createExecutionControllerHandler`, `reconcileExecution` | 1 RWOP `16Gi` PVC (`subPath: checkout`), 1 suspended Job with attempt-fenced `durableJobPolicy` (`backoffLimit: 0`, `FailJob` on `DisruptionTarget` and non-zero exit), 1 CAS unsuspend (`DISPATCHED_BY`), zero auth/model text in Restate journal |
| Replacement runner (`DisruptionTarget` eviction) | `provider-adapters-and-replacement.test.ts` | `runCodexAppServerAdapter`, `runAgyCliAdapter`, `prepareRunnerWorkspace`, `observeJobRunner` | Pod #2 reuses PVC checkout without `checkout -B` reset, preserving branch, unpushed commit, staged/unstaged/untracked files; tampered `.git` rejected; Pod #1 stale status never attributed to evicted Pod #2 |
| Controller restart | `controller-restart-and-lost-write.test.ts` | Fresh `createAgentRunReconciler` instances across restarts, `submitJobRun`, `reconcileExecution`, `validateRunWorkspaceClaim` | Restart before Job create reuses PVC and receives Restate `PreviouslyAccepted` with same `invocationId`; restart before `status.runtimeRef` commit adopts existing Job without re-dispatching Restate; Restate 503 and PVC mid-binding keep run `Pending` with zero stranded Jobs |
| Lost response after a write | `controller-restart-and-lost-write.test.ts`, `steering-and-revoked-authority.test.ts` | `sendExecution`, `submitJobRun`, `createRemoteExecutionReconciler`, `reconcileExecution`, `createRelayRunsService`, `putAndVerifyS3Object`, `createSteeringHandlers` | Lost responses after Restate accept, Job create, Job unsuspend CAS, Relay `start_run`, S3 PUT, and steering `applied` ack all recover idempotently with write count `=== 1` and `ArtifactConflictError` (409) on conflicting S3 bytes |
| Result recovery | `result-recovery-and-indeterminate.test.ts` | `uploadOutputArtifacts`, `createRunnerArtifactHandlers`, `putAndVerifyS3Object`, `limitAgentRunStatusArtifacts`, `readRetainedRunLogs`, `createRelayRunsService` (`get_result`) | Verified SHA-256 readback receipts, 429 retry preserving key, symlink staging rejection, inline `data:` URL stripping, namespace scope enforcement, 502 on corrupted upload readback, and fail-closed `RetainedRunLogsNotFound` / `ArtifactVerificationError` when S3 object body is missing or corrupted despite retained receipts |
| Indeterminate outcome & no duplicate effects | `result-recovery-and-indeterminate.test.ts`, `integration-wiring.test.ts` | `createRelayRunsService`, `SubmissionStore`, `reconcileExecution`, `createCheckpointRecoveryBridge`, `createDurableCheckpointStore`, `hashAgentRunImmutableSpec`, `createAgentRunReconciler` | Unknown-outcome Relay `start_run` stays `Unconfirmed` across restart without calling `submit` twice; payload mutation on same `operationId` rejected; spec drift / stale `invocationId` fenced as `Superseded`; disappeared durable Job without `status.runner` transitions to `RecoveryPending` and settles honestly in `NeedsReconciliation` (`NoCommittedCheckpoint`) without duplicating Jobs; in-flight non-idempotent writes and corrupted S3 checkpoint bodies pause honestly in `NeedsReconciliation` (`UnknownWriteOutcome` / `CheckpointBodyMissing`) |
| Interrupted steering | `steering-and-revoked-authority.test.ts` | `createSteeringHandlers`, `createSteeringStore`, `createRunnerSteering`, `runCodexAppServerAdapter`, `runAgyCliAdapter` | Mid-turn interrupt on both adapters; lost terminal ack idempotent retry; replacement Pod #2 inherits applied `pause` gate, receives queued `resume`, never receives/replays Pod #1's `delivered` directive (409 on cross-Pod ack), and evicted Pod #1 gets 403 |
| Revoked authority | `steering-and-revoked-authority.test.ts` | `createRestateJwtVerifier`, `createExecutionControllerHandler`, `createSteeringHandlers`, `createRunnerArtifactHandlers`, `createRelayMcpHandler`, `verifyRelayToken`, CEL `ValidatingAdmissionPolicy` | Rotated/revoked Restate Ed25519 keys, expired JWT, HS256 downgrade rejected (`401`) with zero K8s reads; revoked runner token rejected (`401`) on steering and uploads (`s3.requests === 0`); revoked S3 credentials fail closed (`503`); revoked operator `patch` RBAC and runner-as-operator escalation denied (`403`); revoked Relay SPIFFE JWT (`401`) and rotated namespace UID denied; real CEL policy denies `RestateDeployment` requesting `agents-sa` |
| Cross-branch wiring & Postgres recovery | `integration-wiring.test.ts` | `createDurableCheckpointStore` (PostgreSQL), `createCheckpointRecoveryBridge`, `createExecutionControllerHandler`, `createExecutionEndpointServices`, `verifySteeringRunner`, `reconcileExecution` + `reconcileSwarmDurableActivation` | Full Attempt 1 eviction -> PostgreSQL checkpoint + verified S3 readback -> Attempt 2 fenced recovery -> `Succeeded` + stale Attempt 1 `StaleAttemptError`; corrupted S3 body -> `NeedsReconciliation` (`CheckpointBodyMissing`); in-flight write -> `NeedsReconciliation` (`UnknownWriteOutcome`) + `reconcileIndeterminateWrite`; Managed/Standalone JWT audience isolation; Swarm fail-closed + wired activation; live writer fencing (`403`/`409`) |
| Missing hooks & integration gate | `missing-hooks.test.ts`, `integration-contracts.ts` | Live empirical probes against `durable-agent-run/*`, `steering-auth.ts`, `retained-run-logs.ts`, `agentrun-artifacts.ts`, `scripts/codex/agent-runner.ts` | `AGENTS_DURABLE_INTEGRATION_STRICT=1` passes with `missing.length === 0` (all 6 empirical cross-branch hooks verified implemented) |
| Opt-in isolated cluster drill contract | `cluster-drill.test.ts`, `cluster-drill.ts` | `validateClusterDrillOptIn`, `buildIsolatedClusterDrillManifests`, `buildIsolatedClusterDrillPlan`, `runOptInIsolatedClusterDrill` | Verifies fail-closed opt-in guardrails, protected namespace rejection, external output directory check, valid `restate` manifests, and cleanup-on-failure without live cluster calls |

## Cross-Branch Integration Hooks Status

`probeDurableIntegrationHooks()` in `services/agents/src/server/durable-agent-run/acceptance/integration-contracts.ts`
empirically exercises live production modules rather than relying on static checklists. All six cross-slice hooks are
implemented and verified on `codex/ar-durable-1213-integrate` (`AGENTS_DURABLE_INTEGRATION_STRICT=1` passes with
`missing.length === 0`):

| Hook ID | Owning Boundary | Integrated Implementation | Status |
| --- | --- | --- | --- |
| `logical-step-operation-replay-identity` | `services/agents/src/server/durable-agent-run/launch.ts`, `durable-execution/contract.ts` | `buildOperationReplayIdentity` binds `(agentRunUid, logicalOperationId, canonicalInputDigest)` with canonical JSON hashing and conflict enforcement | Verified |
| `writer-attempt-generation-and-workspace-fencing` | `services/agents/src/server/v1/{steering-auth,steering,runner-artifacts}.ts`, `steering/schema.ts`, `runner/{steering,artifact-upload}.ts` | `verifySteeringRunner` enforces `workspaceUid` and monotonic `attemptGeneration` across Job annotations, Pod env, request headers, and single active Running Pod fencing (`403`/`409`) | Verified |
| `retained-result-readback-digest-verification` | `services/agents/src/artifact-storage.ts`, `server/{retained-run-logs,relay/service,agents-controller/agentrun-artifacts}.ts` | `limitAgentRunStatusArtifacts` preserves `sha256`/`bytes`/`verifiedReadback`; `getS3ObjectTail` + `readRetainedRunLogs` verify full-object SHA-256 and fail closed with `ArtifactVerificationError` on corruption | Verified |
| `provider-step-indeterminate-write-guard` | `services/agents/src/server/durable-agent-run/{reconcile,checkpoints,checkpoint-recovery-bridge}.ts` | `reserveWriteOperation`, `reconcileIndeterminateWrite` / `reconcileOperation`, and `createCheckpointRecoveryBridge` fence in-flight/unknown writes into `NeedsReconciliation` (`UnknownWriteOutcome`) | Verified |
| `exec-adapter-durable-workspace-and-steering` | `services/agents/scripts/codex/agent-runner.ts` | `runExecAdapter` wires `prepareRunnerWorkspace` (when `AGENTS_DURABLE_WORKSPACE` is configured) and `createRunnerSteering` (boundary pause/resume + honest rejection of unsupported live steering) | Verified |
| `runtime-ref-attempt-generation` | `services/agents/src/server/durable-agent-run/{launch,reconcile}.ts` | `durableJobReference` and `submitJobRun` propagate monotonic `attemptGeneration` annotations, Pod env, and `status.runtimeRef.attemptGeneration` across attempts | Verified |

## Integrated Capability Matrix, Migration, and Honest Limitations

### Capability & Default Status

| Surface | Default Behavior | Opt-In Mechanism | Capability Checks & Status |
| --- | --- | --- | --- |
| Standalone durable Job (`codex-app-server`, `agy-cli`, `anypi`, `exec`) | Unchanged (non-durable Job) | `spec.runtime.type: job` + `spec.runtime.config.execution: restate` | End-to-end wired & live-ready: RWOP PVC, `backoffLimit: 0` attempt fencing, Restate `AgentRunExecution`, PostgreSQL checkpoint + verified S3 recovery bridge, live writer fencing, provider session recovery (`codex-app-server`, `agy-cli` OAuth PVC, `anypi`), and `exec` workspace/steering parity. |
| Workflow durable steps | Unchanged (standard workflow steps) | `spec.runtime.type: workflow` + `spec.runtime.config.execution: restate` (non-loop workflows) | End-to-end wired in `agents-controller/index.ts` via `workflow-hooks.ts` + PostgreSQL `durable_workflow_step_checkpoints` + SigV4 S3 readback + Restate `AgentRunExecution` activation. Workflow loops (`step.loop`) remain fail-closed (`supportsLoops: false`). |
| Swarm durable members | Unchanged (standard Swarm member Jobs) | `spec.coordination.execution: restate` on `AgentSwarm` | End-to-end wired in `supporting-primitives-controller.ts`, `agents-controller/index.ts`, and `controller-http.ts` via `swarm/durable-hooks.ts` (`createSwarmDurableExecutionHooks` + `createSwarmDurableAssignmentLoader`) reusing retained Swarm PVCs without allocating a second checkout. |
| Managed step-level execution (`ManagedAgentRunExecution`) | Unchanged (non-managed runs unaffected; chart default `controllers.restate.managedEnabled: false`) | Cluster `controllers.restate.managedEnabled: true` (`AGENTS_MANAGED_EXECUTION_ENABLED=true`) + per-run `spec.runtime.config: { execution: "restate", managed: true }` | End-to-end wired on pinned `@restatedev/restate-sdk@1.16.5` with isolated JWT audience `/invoke/ManagedAgentRunExecution/run`, PostgreSQL `durable_managed_{generations,operations,approvals}`, live K8s+Ofz authority verification, native OpenAI-compatible & authenticated HTTP provider bridges, and RBAC-protected `/v1/agent-runs/:id/managed/*` operator endpoints. |
| Ofz/Relay reconciliation & protected result recovery | `agents/lab:start_run` read-only lost-response reconciliation active; encrypted result retention double opt-in (disabled unless caller sets `recovery.retain_result: true` AND cluster provisions `OFZ_EXECUTION_RESULT_KEY_FILE`) | `argocd/applications/relay/config.json` wires `reconcile: agents_start_run` + `result_recovery` policy on `start_run`/`get_run`/`get_result`; `start_run` accepts optional `execution: "restate"`; Ofz fails closed before dispatch if `retain_result: true` is requested without `OFZ_EXECUTION_RESULT_KEY_FILE` | Verified in Relay + Ofz + Agents suites. Zero enrollment, grant, identity, or credential-destination changes; encrypted result body storage requires out-of-band `OFZ_EXECUTION_RESULT_KEY_FILE` SealedSecret provisioning in `argocd/applications/ofz/control-plane/api.yaml`. |

### Migration Requirements

1. **Agents CNPG PostgreSQL**:
   - `20261213_agents_durable_execution_checkpoints.ts` (`agent_run_durable_checkpoints`, `agent_run_durable_operations`).
   - `20261214_agents_durable_workflow_checkpoints.ts` (`durable_workflow_step_checkpoints`).
   - `20261214_agents_durable_managed_execution.ts` (`durable_managed_generations`, `durable_managed_operations`, `durable_managed_approvals`).
   - `20261214_agents_run_tool_operations.ts` (`agent_run_tool_fences`, `agent_run_tool_operations`).
2. **Ofz PostgreSQL**: apply `services/ofz/migrations/0010_execution_result_recovery.sql` during normal Ofz migration flow; provision `OFZ_EXECUTION_RESULT_KEY_FILE` via SealedSecret when enabling encrypted execution result retention in `ofz-api`.
3. **Relay / Ofz gRPC contracts & catalog**: `proto/proompteng/authz/v1/platform.proto`, `proto/proompteng/relay/v1/relay.proto`, and `argocd/applications/relay/config.json` stay synchronized via `bun services/relay/generate.ts --check`.
4. **AgentRun CRD (`charts/agents/crds/agents.proompteng.ai_agentruns.yaml`, chart `0.13.2`)**: extends `status.artifacts[]` with optional `sha256`, `bytes`, and `verifiedReadback` fields alongside `status.runner.artifacts.outputArtifacts`, synchronized with `services/agents/src/control-plane/primitive-registry.generated.ts`.

### Explicit Limitations

- **Non-recoverable external side effects**: Durable orchestration cannot make arbitrary shell commands, git pushes, or non-idempotent third-party HTTP/API writes transactional. If a Pod or controller crashes between dispatching an un-idempotent external effect and recording acknowledgement, the run pauses honestly in `NeedsReconciliation` (`UnknownWriteOutcome` / `NoCommittedCheckpoint`) and requires explicit operator or downstream-readback reconciliation rather than blind retry.
- **Workflow loops**: Durable Restate workflow mode explicitly rejects `step.loop` (`supportsLoops: false`) and fails closed instead of silently downgrading to non-durable execution.
- **Encrypted Ofz execution result key prerequisite**: Relay declares `result_recovery` on `agents/lab:{start_run,get_run,get_result}` with double opt-in (`recovery.retain_result: true`), and Ofz fails closed before upstream dispatch until an operator provisions the cluster-local `OFZ_EXECUTION_RESULT_KEY_FILE` secret mount on `Deployment/ofz-api`.
- **Storage & Restate quorum boundaries**: A committed checkpoint receipt never reconstructs a deleted or corrupted S3 object body (`CheckpointBodyMissing`) or a lost RWOP Ceph PVC; durable execution availability remains bounded by Restate quorum and Ceph RBD health.
- **Local vs live cluster validation boundary**: All automated tests (unit, fault-injection, PostgreSQL standalone/workflow/swarm/managed integration, and Ofz+Relay loopback platform fixture) run deterministically without touching live clusters, production workloads, permissions, or Kargo/Argo CD state. Live cluster rollout flows through `main` -> CI -> Kargo -> Argo CD, and isolated disruption drills require explicit operator opt-in and Kubernetes cluster access.

## Opt-In Isolated Cluster Drill

**Do not run live disruption tests during automated branch validation or against shared production workloads.**

The isolated cluster drill module (`services/agents/src/server/durable-agent-run/acceptance/cluster-drill.ts`) is
**fail-closed by default** and enforces all of the following before issuing any command:

1. `AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN=I_UNDERSTAND_ISOLATED_DRILL` must be set explicitly.
2. `AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT` must name the target Kubernetes context explicitly.
3. `AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE` must match `^agents-durable-drill-[a-z0-9-]{1,32}$`. Protected
   namespaces (`agents`, `agents-release`, `argocd`, `default`, `kube-system`, `restate`, `restate-operator`,
   `rook-ceph`, `tailscale`) are rejected.
4. `AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR` must be an absolute path **outside** the git checkout (for example,
   `/tmp/agents-durable-drill-evidence`). Evidence JSON and SHA-256 digests are written there, never inside the repo.
5. `AGENTS_DURABLE_CLUSTER_DRILL_ALLOW_DISRUPTION=true` is required to include the single isolated disruption step
   (deleting only the drill-labelled Pod inside `agents-durable-drill-*`). Shared production `Deployment/agents`,
   `Deployment/agents-controllers`, `RestateDeployment/agents-execution`, and `StatefulSet/restate` are **never**
   mutated or restarted by the drill.

### Running the Isolated Drill (Operator Opt-In Only)

Non-disruptive isolated drill (preflight + two-provider durable submission + binding & hygiene verification + cleanup):

```bash
export AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN=I_UNDERSTAND_ISOLATED_DRILL
export AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT=<explicit-kube-context>
export AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE=agents-durable-drill-01
export AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR=/tmp/agents-durable-drill-01

bun run --cwd services/agents src/server/durable-agent-run/acceptance/cluster-drill.ts
```

Opt-in isolated Pod eviction drill (adds single drill-labelled Pod eviction inside `agents-durable-drill-01`):

```bash
export AGENTS_DURABLE_CLUSTER_DRILL_ALLOW_DISRUPTION=true
bun run --cwd services/agents src/server/durable-agent-run/acceptance/cluster-drill.ts
```

Manual read-only verification checks alongside the drill (explicit `-n <namespace>`, never printing tokens):

```bash
kubectl --context "$AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT" -n agents-release get warehouse/agents stage/agents
kubectl --context "$AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT" -n argocd get application/agents \
  -o jsonpath='{.spec.source.targetRevision}{"\n"}{.status.sync.revision}{"\n"}{.status.sync.status}{"\n"}{.status.health.status}{"\n"}'
kubectl --context "$AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT" -n agents get restatedeployment/agents-execution svc/agents-controllers-execution
kubectl --context "$AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT" -n restate get statefulset/restate pods -o wide
kubectl --context "$AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT" -n "$AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE" get agentruns,jobs,pvc,pods -o wide
```

## Production Rollout and Rollback Criteria

Production changes follow [docs/release-automation.md](../release-automation.md) and [runbooks.md](runbooks.md)
exclusively: **reviewed `main` merge -> `.github/workflows/agents-build-push.yml` image build -> Kargo
`agents-release/agents` Warehouse & Stage promotion (`kargo/agents`) -> Argo CD reconciliation**. Never bypass with
manual SHA/digest bump PRs, `helm rollback`, or direct `kubectl apply`.

### Promotion / Go Gates

All gates must pass before promoting durable execution beyond opt-in drill traffic:

1. **Deterministic acceptance proof green**:
   - `bun run --cwd services/agents tsc` (0 errors)
   - `bun run --cwd services/agents lint` and `lint:oxlint` (0 warnings, 0 errors)
   - `bunx vitest run --config vitest.config.ts src/server/durable-agent-run/` (100% pass)
   - After sibling branch integration: `AGENTS_DURABLE_INTEGRATION_STRICT=1` passes with `missing.length === 0`.
2. **Chart, CRD, and GitOps parity**:
   - `helm lint charts/agents`, `kustomize build --enable-helm argocd/applications/agents`, and
     `charts/agents/tests/test_split_mode_parity.py` pass in CI.
   - `ValidatingAdmissionPolicy/agents-agy-ultra-workload` denies `RestateDeployment` Pods requesting `agents-sa`.
3. **Kargo + Argo live readback**:
   - `agents-release/agents` Freight contains all four run-qualified images sharing source SHA and run ID.
   - `application/agents` is `Synced` and `Healthy` at the exact `kargo/agents` revision.
   - `deployment/agents`, `deployment/agents-controllers`, and `restatedeployment/agents-execution` are fully rolled
     out and ready (`automountServiceAccountToken: false` on `agents-execution` Pods).
   - `statefulset/restate` in namespace `restate` has healthy quorum (`restate-0`, `restate-1`, `restate-2`).
4. **Isolated cluster drill passed**:
   - Non-disruptive + opt-in isolated Pod eviction drill completes with `evidence.json` `passed: true`, zero orphaned
     PVCs after namespace cleanup, and verified SHA-256 artifact readback for two distinct providers.

### Staged Rollout Progression

1. **Stage 0 — Dark / Opt-In Only**: `spec.runtime.config.execution: restate` stays strictly opt-in; default
   `AgentRun`s without `execution: restate` continue on existing Job/Workflow paths unchanged.
2. **Stage 1 — Isolated Drill Namespace**: run the opt-in cluster drill in `agents-durable-drill-*` for two providers.
3. **Stage 2 — Single Low-Risk Provider Canary**: run bounded opt-in durable `AgentRun`s on one non-critical provider
   and observe Restate reconcile latency, PVC binding time, CAS unsuspend counts, and artifact readback.
4. **Stage 3 — Multi-Provider Soak**: enable opt-in across both `codex-app-server` and `agy-cli` runs for a soak
   window confirming zero duplicate effects, zero leaked PVCs, and clean eviction recovery.

### Stop / Rollback Triggers

Halt rollout expansion and initiate rollback immediately if **any** of the following occur:

- **Correctness / safety invariant breach (zero tolerance)**:
  - Any duplicate Job unsuspend, duplicate `AgentRun` submission for one Relay `operationId`, or duplicate external
    write for one `(AgentRun UID, logicalOperationId)`.
  - Any auth token, JWT, S3 credential, prompt, or model output observed in Restate logs, metadata, or journal.
  - Any stale/evicted writer Pod succeeding on steering or artifact upload after replacement or token revocation.
  - Any artifact recovery returning unverified or digest-mismatched bytes, or fabricating output when S3 returns 404.
- **Control-plane or storage degradation**:
  - `RestateDeployment/agents-execution` unavailable (`readyReplicas < 1`) for > 2 minutes or sustained `401` Ed25519
    verification failures on `Service/agents-controllers-execution:8093` (key mismatch / clock skew).
  - Sustained `Blocked` (`RestateDispatchUnavailable` or `WorkspaceBindingPending`) exceeding 5 minutes on healthy
    nodes, or leaked `agentrun-ws-*` RWOP PVCs remaining after terminal `AgentRun` deletion.
  - Elevated `JobMissing` or `Superseded` false positives on active healthy durable runs.

### Rollback Procedure

1. **Stop new opt-in durable submissions**: pause callers submitting `spec.runtime.config.execution: restate` (default
   non-durable `AgentRun`s are unaffected).
2. **Re-promote last known-good Freight via Kargo**:
   - Identify the prior healthy Freight in `agents-release`:
     ```bash
     kubectl -n agents-release get freight -o wide
     kubectl -n agents-release get stage/agents -o yaml
     ```
   - Re-promote that Freight through `agents-release/agents` Stage so Kargo regenerates `kargo/agents` and Argo CD
     reconciles `application/agents` cleanly.
   - Verify rollback readback:
     ```bash
     kubectl -n argocd get application/agents \
       -o jsonpath='{.spec.source.targetRevision}{"\n"}{.status.sync.revision}{"\n"}{.status.sync.status}{"\n"}{.status.health.status}{"\n"}'
     kubectl -n agents rollout status deployment/agents --timeout=5m
     kubectl -n agents rollout status deployment/agents-controllers --timeout=5m
     ```
3. **Preserve in-flight durable runs cleanly**:
   - Do **not** force-delete active `AgentRun`s or strip `ownerReferences` from `agentrun-ws-*` RWOP PVCs while a
     running Job Pod is still attached; allow running Jobs to reach terminal phase or cancel via `agentctl` so
     Kubernetes garbage collection reaps Jobs, steering ConfigMaps, and RWOP PVCs cleanly.
   - Retain drill/incident diagnostics outside the git checkout and record exact commit SHA, Freight ID, and trigger
     evidence before retrying forward fixes.
