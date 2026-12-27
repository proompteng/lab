# Durable Managed AgentRun Execution

Status: Implemented and wired opt-in managed execution path (`services/agents/src/server/durable-agent-run/managed/`,
2026-12-14). Source code, PostgreSQL migrations, Helm templates (`charts/agents/templates/{execution,deployment,deployment-controllers}.yaml`),
and live GitOps state (`argocd/applications/agents/values.yaml`) are authoritative.

## Evaluation of `@restatedev/harness`

We evaluated `@restatedev/harness@0.4.0` (npm tarball `sha512-ZDpQNQgus2MDNuVUopHyTGuzQAUun9/9dESJGax5Q1T9g3/RWaMMz0D4+LVKVY+jPtnK4t/8LfDN+vkmQJyX5A==`)
directly against `proompteng/lab`'s pinned Restate stack, journal privacy boundary, and native `AgentProvider` runtimes.

### Summary Matrix

| Criterion                                      | `proompteng/lab` Requirement / Baseline                                                                                                                                                                  | `@restatedev/harness@0.4.0` Verified Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Fit                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Pinned Restate SDK                             | `@restatedev/restate-sdk@1.16.5` (exact pin across `services/agents`, `services/bayn`, `apps/froussard`, `bun.lock`); Restate server `1.8.1-hotfix.3` (`argocd/applications/restate/kustomization.yaml`) | Declares `peerDependencies` `@restatedev/restate-sdk@^1.18.2` and `@restatedev/restate-sdk-gen@^1.18.2` (`package.json:66-69`)                                                                                                                                                                                                                                                                                                                                                                         | Incompatible without upgrading pinned SDK and adding a second generator SDK |
| Dependency surface                             | Avoid unrelated dependency upgrades                                                                                                                                                                      | Direct deps `ai@7.0.26`, `zod@^4.6.5`, `@modelcontextprotocol/client@2.3.0`, `quickjs-emscripten-core@0.32.0`, `@jitl/quickjs-singlefile-cjs-release-sync@0.32.0`, `minisearch@7.2.0` (`package.json:53-61`)                                                                                                                                                                                                                                                                                           | Incompatible with minimal dependency boundary                               |
| Journal privacy                                | No auth material, prompts, model text, reasoning, or tool bodies in Restate journal or K/V state; `RestateDeployment/agents-execution` runs unprivileged (`automountServiceAccountToken: false`)         | `journaledModel()` (`dist/model.js:5-11`) journals full `ModelResponse` (`text`, `output`, `calls[].input`, `reasoning`); `modelGateway()` (`dist/provider.js`) sends full `ModelRequest` over Restate RPC; `asyncTool()` (`dist/tool.js:72-102`) journals full tool JSON outputs; `Conversation` (`dist/conversation.js:16-40`) stores plaintext message chunks and summaries in Restate K/V state and journals them on read; `approve()` (`dist/tool-executor.js:108-122`) includes raw `call.input` | Hard violation of journal privacy and unprivileged worker boundary          |
| Provider compatibility                         | Preserve native provider access (`codex-app-server`, `agy-cli` with OAuth PVC, `anypi` Pi SDK + Flamingo vLLM, custom `AgentProvider` specs)                                                             | `aiModel()` (`dist/provider.js:195-250`) binds to Vercel AI SDK v7 `LanguageModel` (`generateText`/`streamText`), applies provider-specific `providerOptions`, and throws `UnsupportedFunctionalityError` on `providerExecuted` tools (`dist/provider.js:178-182`)                                                                                                                                                                                                                                     | Incompatible with heterogeneous native providers                            |
| Replay identity & writer fencing               | `(AgentRun UID, logical operationId)` replay identity, canonical `inputDigest` conflict detection, `(workspaceUid, attemptGeneration)` writer fencing                                                    | No `AgentRun UID` + logical `operationId` input-digest conflict check; no workspace PVC UID or attempt-generation writer fence                                                                                                                                                                                                                                                                                                                                                                         | Missing required invariants                                                 |
| Checkpoint body & unknown-outcome write safety | Opaque access-controlled result references with SHA-256 readback; never blindly repeat a write with an unknown outcome                                                                                   | Stores inline transcripts rather than access-controlled blob refs; on interrupted open tool calls, `continuedHistory()` (`dist/run-history.js:51-67`) appends a synthetic `cancelled` tool message (`"It may have taken effect."`) and lets the loop continue                                                                                                                                                                                                                                          | Violates unknown-outcome write fencing                                      |

### Decision

Do **not** adopt `@restatedev/harness`. Instead, `services/agents/src/server/durable-agent-run/managed/` implements a
provider-independent managed execution path directly on the repository's pinned `@restatedev/restate-sdk@1.16.5`,
reusing existing Restate Ed25519 JWT authentication (`../auth.ts`), Kubernetes workspace PVC validation
(`../workspace.ts`), S3 artifact write-and-readback verification (`../../../artifact-storage.ts`), run-scoped artifact
keys (`../../../runner-artifacts.ts`), and canonical JSON hashing (`../../agents-controller/template-hash.ts`).

The existing standalone Job-mode durable activation path (`AgentRunExecution` in `../workflow.ts`, `../reconcile.ts`,
and `../launch.ts`) remains intact for opaque CLI runners (`codex`, `agy-ultra`, `anypi`).

## Architecture and Trust Boundary

```mermaid
flowchart LR
    Restate["Restate Server (1.8.1)"] --> Worker["Unprivileged RestateDeployment (ManagedAgentRunExecution)"]
    Worker -- "Opaque metadata + per-attempt Ed25519 JWT (inside ctx.run only)" --> Bridge["Authenticated HTTP Bridge (/internal/durable-agent-run/managed/*)"]
    Bridge --> Executor["Privileged Managed Executor"]
    Executor --> Fence["Live Workspace Fence (workspaceUid + attemptGeneration + specHash)"]
    Executor --> Auth["Fresh Authority Verifier (Ofz / Relay / RBAC)"]
    Executor --> Store["Access-Controlled S3 Checkpoint Store (run-scoped keys + SHA-256 readback)"]
    Executor --> Provider["Native ManagedProviderAdapter (codex / agy-ultra / anypi / custom)"]
    Operator["Operator / Relay Control Plane"] -- "Shared workflow handlers (decideApproval / interrupt / resume / reconcileUnknownOutcome / status)" --> Restate
```

### Module Inventory

| Module                                                                     | Responsibility                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/agents/src/server/durable-agent-run/managed/contracts.ts`        | Strict Zod schemas (`z.strictObject`), deterministic identity derivation (`modelLogicalStepId`, `toolLogicalStepId`, `deriveManagedOperationId`, `deriveCheckpointRefId`, `deriveApprovalId`), canonical `inputDigest` hashing, opaque `CheckpointRef` contract, error types, and runtime `assertJournalSafePayload()` guard |
| `services/agents/src/server/durable-agent-run/managed/checkpoint-store.ts` | Run-scoped access-controlled checkpoint storage (`createS3ManagedCheckpointStore` reusing `putAndVerifyS3Object` with `If-None-Match: *` and bounded SigV4 readback, plus `createInMemoryManagedCheckpointStore`) and `ManagedOperationLedger` tracking `(agentRunUid, operationId, inputDigest)` state transitions          |
| `services/agents/src/server/durable-agent-run/managed/provider-adapter.ts` | Provider-independent `ManagedProviderAdapter` and `ManagedProviderRegistry` interfaces preserving native provider credentials, transports, reconciliation, and verifiable stop receipts                                                                                                                                      |
| `services/agents/src/server/durable-agent-run/managed/executor.ts`         | Privileged execution backend (`createManagedExecutionExecutor`), Kubernetes-backed live writer fence (`createKubernetesWorkspaceFenceAuthority` reusing `validateRunWorkspaceClaim` and `hashAgentRunImmutableSpec`), fresh authority enforcement, verified readback, and unknown-outcome write protection                   |
| `services/agents/src/server/durable-agent-run/managed/http-bridge.ts`      | Signed HTTP boundary (`createManagedExecutionControllerHandler`, `createRemoteManagedExecutionClient`, `createManagedExecutionJwtVerifier`) bound to dedicated Restate JWT audience `/invoke/ManagedAgentRunExecution/run`                                                                                                   |
| `services/agents/src/server/durable-agent-run/managed/workflow.ts`         | Restate SDK `1.16.5` workflow (`ManagedAgentRunExecution`, `enableLazyState: false`) with exclusive `run` handler and concurrent shared control handlers (`decideApproval`, `interrupt`, `resume`, `reconcileUnknownOutcome`, `status`)                                                                                      |
| `services/agents/src/server/durable-agent-run/managed/postgres-store.ts`   | Persistent PostgreSQL implementations of `ManagedGenerationStore`, `ManagedOperationLedger`, and `ManagedApprovalStore` (`migrations/20261214_agents_durable_managed_execution.ts`) storing only opaque refs, digests, and fencing metadata (zero prompts or secrets)                                                      |
| `services/agents/src/server/durable-agent-run/managed/authority.ts`        | Live `ManagedAuthorityVerifier` checking Kubernetes `AgentRun`/`Agent`/`AgentProvider`, immutable `specHash`, `resolveProviderReadinessBlock`, live Ofz `AgentProviderAuthorizer` when `spec.authorization.mode: ofz`, and PostgreSQL approval receipts/expiry                                                             |
| `services/agents/src/server/durable-agent-run/managed/native-providers.ts` | Provider-independent native adapters (`createOpenAiCompatibleManagedAdapter` for AnyPi/Flamingo/OpenAI-compatible APIs, `createHttpNativeProviderBridge` for native `codex-app-server`/`agy-cli`/custom bridges with fencing headers, and `createKubernetesManagedProviderRegistry` resolving Secrets only at execution time) |
| `services/agents/src/server/durable-agent-run/managed/control-client.ts`   | Restate ingress dispatch (`sendManagedExecution`) and shared handler client (`createManagedWorkflowControlClient`) enforcing `assertJournalSafePayload()` on every request and status readback                                                                                                                             |
| `services/agents/src/server/durable-agent-run/managed/runtime.ts`          | Opt-in toggle (`AGENTS_MANAGED_EXECUTION_ENABLED=true`), `createDefaultManagedExecutionBackend`, namespace-scoped S3 checkpoint store, and `launchManagedAgentRun` (binds RWOP PVC, stores private `run_input` in S3, initializes Postgres generation 1, sends opaque ref to Restate)                                      |
| `services/agents/src/server/v1/managed-execution.ts` & `routes/v1/agent-runs/$id/managed/*.ts` | RBAC-protected operator control-plane routes (`status`, `approvals`, `interrupt`, `resume`, `reconcile`) reusing Kubernetes TokenReview + SubjectAccessReview + `rejectRunnerOperator` so runner tokens cannot act as operators                                                                           |
| `services/agents/src/server/durable-agent-run/managed/index.ts`            | Barrel export for integration callers                                                                                                                                                                                                                                                                                        |

## Verified Capabilities

1. **Zero Auth Material or Model Text in Restate**:
   - Every workflow input, `ctx.run` return value, `ctx.set` K/V state write, durable promise payload, and workflow
     outcome is validated against strict Zod schemas and `assertJournalSafePayload()`.
   - Forbidden keys (`prompt`, `systemPrompt`, `messages`, `content`, `text`, `reasoning`, `arguments`, `headers`,
     `authorization`, `token`, `jwt`, `secret`, `url`, `key`, etc.), JWT/Bearer/AWS SigV4/PEM patterns, raw URLs, and
     strings over 256 bytes fail before journaling.
   - Per-attempt signed Restate Ed25519 JWTs are extracted strictly inside `ctx.run` via `extractRestateAuthHeaders()`
     and verified on the privileged HTTP bridge against audience `/invoke/ManagedAgentRunExecution/run` (isolated from
     `/invoke/AgentRunExecution/run`).
2. **Deterministic Replay Identity & Input-Digest Conflict Detection**:
   - Logical steps derive deterministic `operationId = op_<sha256(uid, logicalStepId)[0..32]>` independent of
     `attemptGeneration`, timestamps, or worker restarts.
   - Retries preserve the exact `operationId` and `inputDigest`. Reusing an `operationId` with a different canonical
     `inputDigest`, `logicalStepId`, `toolName`, or `effectClass` fails immediately with `OperationInputConflictError`
     (HTTP `409` -> `restate.TerminalError`).
3. **Opaque, Access-Controlled Checkpoints by Reference with Verified Readback**:
   - Prompts, model responses, reasoning, tool arguments, and tool results live only in private artifact storage under
     `agentruns/<namespace>/<name>/<uid>/managed/<kind>/<refId>.json`, validated with `isRunScopedArtifactKey()`.
   - Restate stores only opaque `CheckpointRef` receipts (`refId`, `kind`, `sha256`, `bytes`, `verifiedReadback: true`).
   - Every replay, resume, model turn hydration, tool input read, and operator adoption reads back the backing object and
     verifies byte length, SHA-256 digest, and envelope `RunArtifactScope`. Missing or tampered bodies fail explicitly as
     `NeedsReconciliation` (`checkpoint_body_missing` / `checkpoint_digest_mismatch`) — a receipt alone never restores a
     missing body.
4. **Live Writer Fencing (`workspaceUid` + `attemptGeneration`)**:
   - Every step checks the live workspace PVC UID, immutable `specHash`, `invocationId`, and `attemptGeneration`.
   - Pause/resume, cancel/stop, and unknown-outcome reconciliation advance `attemptGeneration` monotonically with
     idempotent transition IDs (safe across lost ACKs), permanently fencing stale writers.
5. **Durable Approvals, Concurrent Interrupts, and Pause/Resume**:
   - Approval IDs are deterministically bound to `(AgentRun UID, operationId, inputDigest)` and checked against active
     `attemptGeneration`. Duplicate identical decisions are idempotent; conflicting decisions fail with `409`.
   - Approval waits race `approvalPromise`, `cancelPromise`, and bounded `ctx.sleep(approvalTimeoutMs)`. An interrupt
     arriving during an approval wait or pause wakes immediately without blocking behind an exclusive handler.
   - Even after approval is granted, the privileged executor re-verifies current authority before tool dispatch.
   - Clean cancellation requires a verified stop receipt (`stopped: true`, `cleanupVerified: true`); an unverified stop
     fences the workspace generation and halts in `NeedsReconciliation` (`stop_unverified`).
6. **Unknown-Outcome Write Protection**:
   - Tool calls declare `effectClass`: `read_only`, `idempotent_write`, or `non_idempotent_write`.
   - Crashed or ambiguous `idempotent_write` and `non_idempotent_write` calls must pass `reconcileOperation()`. If
     reconciliation proves `completed`, the verified result is adopted without re-execution; if `in_progress`, retries
     observe the same `operationId`; if `unknown`, the workflow halts in `NeedsReconciliation` and never blindly repeats
     the write.
   - When `reconciliationWaitMs > 0`, an authorized operator can explicitly resolve the halt via
     `reconcileUnknownOutcome` (`adopt_verified_result` with full readback verification, `confirm_not_started_retry`
     preserving the exact `operationId` at an incremented generation, or `abort_run`).

## Opt-In Activation and Rollout Wiring

Managed execution is **opt-in at both cluster and `AgentRun` levels** and leaves all default non-durable and standalone Job-mode durable `AgentRun`s untouched:

1. **Cluster Opt-In (`charts/agents`)**:
   - Chart default `controllers.restate.managedEnabled` is `false` (unset).
   - Setting `controllers.restate.managedEnabled: true` (as in `argocd/applications/agents/values.yaml`) wires:
     - `AGENTS_MANAGED_EXECUTION_CONTROLLER_URL=http://agents-controllers-execution.<ns>.svc.cluster.local:8093` on unprivileged `RestateDeployment/agents-execution` (registering `ManagedAgentRunExecution` alongside `AgentRunExecution`, preserving `automountServiceAccountToken: false`).
     - `AGENTS_MANAGED_EXECUTION_ENABLED=true` on `Deployment/agents-controllers` (auto-mounting `createDefaultManagedExecutionBackend` on `/internal/durable-agent-run/managed/*` verified against audience `/invoke/ManagedAgentRunExecution/run`).
     - `AGENTS_MANAGED_EXECUTION_ENABLED=true` and `AGENTS_RESTATE_INGRESS_URL` on `Deployment/agents` (enabling opt-in submission validation and `/v1/agent-runs/:id/managed/{status,approvals,interrupt,resume,reconcile}`).
2. **Per-Run Opt-In**:
   - Callers explicitly specify `spec.runtime.type: job` and `spec.runtime.config: { execution: "restate", managed: true }` (cannot be combined with `workflow`, `swarm`, or `backoffLimit`; rejected fail-closed with `400`/`InvalidExecutionConfig` whenever managed execution is disabled).
   - Private prompt/systemPrompt/parameters are stored only in run-scoped S3 (`run_input`); `AgentRunReconciler` projects `WaitingApproval`, `Paused`, `NeedsReconciliation`, `Succeeded`, `Failed`, and `Cancelled` from Restate and sends idempotent `interrupt(cancel)` on deletion or `SpecImmutableViolation`.
3. **Database Migrations**:
   - `20261214_agents_durable_managed_execution` creates `durable_managed_generations`, `durable_managed_operations`, and `durable_managed_approvals` on the existing Agents CNPG database (zero standalone scheduler or duplicate policy database).

## Limitations

- **External Side-Effect Atomicity**: A durable workflow cannot make arbitrary shell commands or non-idempotent external
  API writes transactional. Providers and tools without native idempotency keys or authoritative readback still require
  explicit operator reconciliation when a crash happens between dispatch and acknowledgement.
- **Opaque CLI Runners**: Existing Job-mode runners (`codex-app-server`, `agy-cli`, `anypi-runner`) only gain per-model
  and per-tool checkpoint durability when configured with an authenticated native HTTP bridge (`AGENTS_MANAGED_BRIDGE_URL`)
  or OpenAI-compatible API endpoint (`OPENAI_BASE_URL`); standalone Job activation via `AgentRunExecution` remains
  coarse-grained at the Job/Pod boundary.
- **Storage & Restate Infrastructure**: A healthy workflow cannot reconstruct deleted S3 checkpoint objects or a lost
  Ceph PVC, and workflow availability remains bounded by the deployed Restate cluster's quorum and election settings.
- **Live Cluster Verification**: Automated tests (`contracts.test.ts`, `executor.test.ts`, `workflow.test.ts`,
  `managed-runtime.integration.test.ts`, and `agent-run-reconciler.test.ts`) verify deterministic replay, journal privacy,
  PostgreSQL storage/fencing, S3 SigV4 write/readback, Kubernetes fence validation, Ed25519 JWT isolation, live Ofz
  revocation, RBAC operator enforcement, and native OpenAI + Codex/AGY HTTP bridges; live Restate cluster soak and
  isolated cluster drills run only through the normal `main` -> CI -> Kargo -> Argo CD pipeline with explicit opt-in.
