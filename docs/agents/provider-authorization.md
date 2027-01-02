# Provider Authorization for AgentRuns and Native Swarms

This document describes the provider-neutral authorization architecture for sensitive `AgentProvider` resources (when
opted into `spec.authorization.mode: ofz`), its enforcement boundaries across Ofz and Kubernetes admission, explicit
deployment prerequisites, staged fail-closed rollout, and safe rollback.

> **Current live `agents/agy-ultra` posture (`#17480`, `96f3d98b19`):** `AgentProvider/agy-ultra` currently runs with
> `spec.authorization.mode: none` and `protectedVolumes: [agy-ultra-shared-session]` (workload-isolated mode). The
> **preferred default** submission path is **authenticated Agents Shell** (`create_agent_run` via
> `MCP_DEPLOYMENT_BINDINGS`). Authenticated callers with `create agentruns` RBAC in `agents` (including direct
> bearer-token callers on `POST /v1/agent-runs` or `POST /mcp`) may also submit `agy-ultra` `job` runs without Ofz
> leases/launch receipts; standalone unauthenticated `agents` MCP returns `401`. `job`-only runtime, pinned runner image,
> immutable `spec`, read-only `agy-ultra-shared-session` mounts, `SecretBinding` enforcement, and service-account bans
> on `pods/exec` and PVC copy/snapshot remain enforced. See
> [agentrun-creation-guide.md](agentrun-creation-guide.md#run-antigravity-with-personal-google-ai) for the default
> submission path.

## Authority Split

- **Ofz owns who may use a provider.** Every decision on an Ofz-authorized provider is evaluated live against SpiceDB
  (`agents_provider`) and durable PostgreSQL grant/lease state, recorded in `ofz.audit` with a post-audit consistency
  recheck, and fails closed when proofs are absent, stale, mismatched, revoked, or when Ofz is unavailable.
- **Kubernetes admission owns workload, identity, and credential isolation.** A fail-closed
  `ValidatingWebhookConfiguration` (`agents-provider-authorization`) paired with in-apiserver `ValidatingAdmissionPolicy`
  resources (`argocd/applications/agents/agy-ultra-admission.yaml`) enforces runtime isolation (`job`-only), read-only
  credential mounts (`agy-ultra-shared-session`), reserved control-plane service accounts (`agents-sa`, `agents-swarm`,
  `agents-provider-admission`), interactive pod access (`pods/{exec,attach,portforward,proxy,ephemeralcontainers}`), and
  credential volume copy/snapshot protection (`persistentvolumeclaims`, `volumesnapshots`).
- **No inferred owner authority and no general controller bypass.** Owner authority is never inferred from user-supplied
  names (such as `agy-ultra-*`), labels, annotations, or controller identity. Reserved control-plane service accounts are
  explicitly rejected by Ofz from principal binding and human authority assertions.
- **Open and workload-isolated providers do not call Ofz.** Providers that omit `spec.authorization` or set
  `spec.authorization.mode: none` (such as `codex`, `anypi`, and currently `agy-ultra`) continue using Kubernetes RBAC
  and authenticated control-plane flows without calling Ofz. Providers with `mode: none` that declare
  `protectedVolumes` (such as `agy-ultra` with `agy-ultra-shared-session`) still enforce workload isolation: `job`-only
  runtime, pinned runner image (no `spec.workload.image` override), immutable `spec`, read-only credential mounts, and
  `POST /v1/agent-runs` TokenReview + `SubjectAccessReview` (`create agentruns`) verification.

## Provider Contract (`AgentProvider.spec.authorization`)

`AgentProvider` defines a provider-neutral authorization block in `services/agents/api/agents/v1alpha1/types.go` and
`charts/agents/crds/agents.proompteng.ai_agentproviders.yaml`:

```yaml
spec:
  authorization:
    mode: ofz # none | ofz
    resourceId: agents/agy-ultra # defaults to <namespace>/<provider>
    account: personal-google-ai # required when mode=ofz
    allowSwarmDelegation: true # default true
    requireJobRuntime: true # default true
    protectedVolumes:
      - agy-ultra-shared-session # unioned with spec.workload.volumes PVC claims
```

Malformed or unknown `spec.authorization` configurations fail closed at admission, controller launch, workflow
reconciliation, and Swarm operations.

## Ofz Authorization Model

- **SpiceDB schema (`services/ofz/platform/schema.base.zed`):** `definition agents_provider` defines direct and
  workspace-backed relations `user`, `delegator`, `interactive_user`, and `administrator`, with permissions `use`,
  `delegate`, `interactive`, and `administer`.
- **Policy catalog (`services/ofz/platform/policies.base.json`):** Registers `agents.provider` and actions
  `agents.provider.{use,delegate,interactive,administer}`.
- **Service enrollment (`services/ofz/platform/services.base.json`):** Enrolls three least-privilege SPIFFE workloads
  with **zero grants**:
  - `spiffe://proompteng.ai/ns/agents/sa/agents-provider-admission` -> role `agents.admission`
  - `spiffe://proompteng.ai/ns/agents/sa/agents-sa` (`agents-controllers` container only) -> role `agents.controller`
  - `spiffe://proompteng.ai/ns/agents/sa/agents-swarm` (`coordination` container only) -> role `agents.swarm`
- **Database schema (`services/ofz/migrations/0011_agent_provider_authz.sql`):** Adds `ofz.principal_bindings`,
  `ofz.agent_provider_grants`, and `ofz.agent_provider_leases` with zero seeded production bindings or grants.
- **RPC surface (`proto/proompteng/authz/v1/platform.proto`):**
  - `AuthorizeAgentProvider` (7 fail-closed stages below)
  - `RevokeAgentProviderGrant` (cascading revocation of grants and descendant leases/receipts)
  - `ListPrincipalBindings` / `PutPrincipalBinding` (`platform.administration` inspection and fresh-MFA management of
    verified external principal -> Ofz human bindings via `https://admin.proompteng.ai` `/api/platform/principal-bindings`;
    rejects reserved control-plane service accounts)

## End-to-End Decision Path

| Stage | Caller Role | Trigger | What Ofz Verifies & Binds |
| --- | --- | --- | --- |
| `RUN_ADMISSION` | `agents.admission` | `AgentRun` `CREATE` | Standalone: verified K8s principal -> `#use` -> creates UID-bound `agent_run` grant. Swarm (`agents-sa`): verifies live `Swarm` UID, single-assignment `swarm_member` lease (`swarm_uid`, `member_name`, `run_nonce`, `agent_ref`, `provider`, `account`, `model`), live issuer `#use` + `#delegate`, and atomically binds `run_uid`. |
| `SWARM_ADMISSION` | `agents.admission` | `Swarm` `CREATE`/`UPDATE` | Verified K8s principal -> `#use` + `#delegate` for every protected provider in `coordination.providers` -> records immutable `swarm_uid`, allowed agents, and allowed models. |
| `SWARM_ACTION` | `agents.swarm`, `agents.controller` | `board`, `update`, `add`, `model`, `restart`, `resume`, `delegate`, `create` | Operators: verifies K8s principal owns grant (or holds `#administer`) + live `#use`/`#delegate` + scope. Runners: verifies active bound `swarm_member` lease (`actor_member_name`, `actor_run_uid`) + Swarm ceiling. Controller (`create`/`restart`/`resume`): rechecks grant + live SpiceDB and issues a single-assignment `swarm_member` lease. |
| `LAUNCH_RECHECK` | `agents.controller` | Immediately before creating ConfigMaps/Jobs in `job-runtime.ts` | Rechecks live grant/lease, `run_uid`, Swarm lease/nonce/model parity, and live SpiceDB permissions; issues a 2-minute `launch_receipt` attached to `Job` annotation `agents.proompteng.ai/provider-auth-receipt`. Fails closed with zero ConfigMaps/Jobs created if denied, revoked, or unavailable. |
| `JOB_ADMISSION` | `agents.admission` | `Job` `CREATE` by `agents-sa` | Verifies `Job -> AgentRun -> Agent -> AgentProvider`, read-only protected volumes, provider SA, matching labels, and live `launch_receipt` against Ofz. |
| `INTERACTIVE_ACCESS` | `agents.admission` | `pods/{attach,exec,portforward,proxy,ephemeralcontainers}` | Resolves live `Pod` (regardless of name) via SA, PVC claims, and `Pod -> Job -> AgentRun -> Agent -> AgentProvider`; verifies `#interactive` (or `#administer` across protected providers for control-plane Pods). |
| `PROVIDER_ADMIN` | `agents.admission` | `Agent`/`AgentProvider` mutation, direct maintenance Pods, PVC/VolumeSnapshot copies | Verifies GitOps principal (`argocd-application-controller`) for config sync, or live `#administer` for human administrative operations. |

Shared `agents-sa` control-plane APIs (`v1/agent-run-submit`, `v1/typed-resources`, `v1/agents`, `agentctl-grpc`,
`supporting-schedule-runner`, `orchestration-controller`) reject submissions and mutations targeting Ofz-authorized
(`mode: ofz`) providers. For workload-isolated `mode: none` providers (such as `agy-ultra`), `POST /v1/agent-runs`
accepts authenticated operator bearer tokens and bound `MCP_DEPLOYMENT_BINDINGS` deployments (such as `agents-shell`)
after `TokenReview`, runner-token rejection, and `SubjectAccessReview` (`create agentruns` in the target namespace),
while enforcing `job`-only runtime and rejecting `spec.workload.image` overrides. Workflow runtime reconciliation
(`workflow-reconciler.ts`) fails closed with `ProviderRuntimeNotAllowed` for providers with `requireJobRuntime: true`.

## Deployment Prerequisites and Required Approvals

No production bindings, grants, cluster modifications, or live policy changes are applied by this branch. Before enabling
`providerAuthorization` in production, complete and review these explicit prerequisites:

1. **Code & Policy Review Approval:** Review and merge the Ofz schema/policy/migration changes, SPIRE `ClusterSPIFFEID`
   additions (`argocd/applications/spire-server/values.yaml`), `ofz-api` NetworkPolicy ingress
   (`argocd/applications/ofz/control-plane/network-policy.yaml`), Agents webhook/controller/swarm changes, and admission
   manifest updates.
2. **Ofz Release & Database Migration:** Promote the new `ofz` image through normal release automation (`main` -> CI ->
   Kargo -> Argo CD) so migration `0011_agent_provider_authz.sql`, the updated `schema.zed`/`policies.json`/`services.json`,
   and `ofz-api` NetworkPolicy ingress from namespace `agents` (`agents-provider-admission`, `agents-controllers`,
   `agents-swarm`) are active.
3. **SPIRE Workload Identity Provisioning:** Reconcile `spire-server` so X.509 SVIDs are issued to:
   - `spiffe://proompteng.ai/ns/agents/sa/agents-provider-admission`
   - `spiffe://proompteng.ai/ns/agents/sa/agents-sa` (scoped strictly to `app.kubernetes.io/name=agents-controllers`,
     container `agents-controllers` — never `agents` control-plane pods)
   - `spiffe://proompteng.ai/ns/agents/sa/agents-swarm` (container `coordination`)
4. **Reviewed Personal Human Principal Binding & Provider Grants:** Confirm the owner's verified personal Kubernetes
   OIDC principal (`issuer_namespace: "kubernetes"`, `principal: "oidc:greg"`) is bound to their admitted Ofz human ID
   and granted the required SpiceDB tuples on `agents_provider:agents/agy-ultra` (`user`, `delegator`,
   `interactive_user`, `administrator`). Shared `system:*` service accounts (including `argocd-application-controller`,
   `agents-sa`, `agents-swarm`, and `agents-provider-admission`) and the generic `admin` principal are strictly
   forbidden from asserting personal human provider authority or inheriting personal grants.
5. **Verified Personal Owner Submission Path (`oidc:greg`):** Before enabling Stage 2 admission cutover, configure and
   verify the owner-only `galactic-oidc` (`kubernetes-cli`) PKCE OIDC context documented in
   `docs/runbooks/galactic-kubernetes-access.md` (`kubectl --context galactic-oidc auth whoami` -> `oidc:greg`), rather
   than generic `admin`. `agentctl swarm` natively executes `.users[0].user.exec` (`ExecCredential`) so personal OIDC
   contexts authenticate directly to `agents-swarm` without falling back to a shared ServiceAccount token.
6. **cert-manager Webhook Certificate Readiness:** Confirm cert-manager and cainjector are healthy in the cluster before
   enabling `providerAuthorization.webhook.enabled: true` so `Certificate/agents-provider-admission-tls` and
   `cert-manager.io/inject-ca-from: agents/agents-provider-admission-tls` populate cleanly.

## Staged Fail-Closed Rollout

Roll out in stages so naming-based authorization and blanket Swarm exclusion are replaced **only after** Ofz migration
`0011`, SPIRE identities, live human bindings/grants, and the fail-closed webhook pods are all verified ready:

1. **Stage 0 — Foundation, SPIRE, and Live Webhook Readiness (Deployed by this PR):**
   - Release Ofz (migration `0011_agent_provider_authz.sql`, updated `schema.zed`/`policies.json`/`services.json`,
     `ofz-api` NetworkPolicy ingress from namespace `agents`) and `spire-server` `ClusterSPIFFEID` entries.
   - Release Agents with `AgentProvider.spec.authorization` CRD, `provider-admission-certificate.yaml`,
     `providerAuthorization.enabled: true`, `providerAuthorization.webhook.enabled: true`, and
     `providerAuthorization.webhook.registerValidatingWebhook: false` in `argocd/applications/agents/values.yaml`.
   - `Deployment/agents-provider-admission` (2 HA replicas, cert-manager TLS cert, live SPIRE SVID verified by
     `/readyz`), `Service/agents-provider-admission`, `PodDisruptionBudget`, `NetworkPolicy`, and SPIRE CSI mounts on
     `agents-controllers` and `agents-swarm` all deploy and become Ready.
   - `argocd/applications/agents/agy-ultra-agent.yaml` leaves `spec.authorization` unset, and
     `argocd/applications/agents/agy-ultra-admission.yaml` keeps the existing static fail-closed owner VAPs active while
     immediately reserving the `agents-swarm` and `agents-provider-admission` control-plane service accounts and Pods.
   - Existing `agy-ultra` standalone entitlements, `codex`, and `anypi` continue uninterrupted with zero risk of lock-out.
2. **Stage 1 — Principal Binding & SpiceDB Grants (One-Time Personal Owner Seed + Admin Management):**
   - `ofz-policies-onboard` (`services/ofz/platform/services.base.json` -> `services/ofz/src/platform/onboarding.rs`)
     performs a one-time, `applied_command`-marker-guarded seed strictly for the verified personal identity of an
     **existing admitted platform administrator** (`ofz.memberships` `role IN (1, 2)`, matching `github_id` `12027037`):
     - Seeds `ofz.principal_bindings` exclusively for the owner's verified personal Kubernetes OIDC principal
       (`kubernetes:oidc:greg`) using `ON CONFLICT DO NOTHING`. Shared `system:*` service accounts (including
       `argocd-application-controller`, `agents-sa`, `agents-swarm`, and `agents-provider-admission`) and the generic
       `admin` principal are strictly forbidden from asserting personal human provider authority or inheriting personal
       grants, and any unintended `ofz-onboarding` rows for them are automatically disabled on onboarding.
     - Seeds owner relations (`user`, `delegator`, `interactive_user`, `administrator`) on
       `agents_provider:agents/agy-ultra` for that verified existing personal administrator only (never workspace-wide).
     - Once each one-time `applied_command` marker is committed in SpiceDB, any subsequent disable or revocation via
       `https://admin.proompteng.ai` persists across all future onboarding runs.
   - Additional principals, owner updates, or revocations are managed through
     `https://admin.proompteng.ai/workspaces/e984074d-8b6d-5244-9fdb-59ff5d4a5836/people` (**External principal
     bindings**, `PutPrincipalBinding`) and `/resources` (**Resource access**, `WritePolicyRelationships`) with fresh
     MFA. Never grant to "All workspace members" or any shared control-plane service account.
   - Audit-verify `ofz.audit` receipts, confirm zero bindings exist for `agents-sa`, `agents-swarm`, or
     `agents-provider-admission`, and run non-mutating `AuthorizeAgentProvider(dry_run: true)` / webhook checks.
3. **Stage 2 — Zero-Window Admission Cutover (Gated on Isolation & Verified Personal Owner Path):**
   - Confirm Ofz migration `0011`, SPIRE SVIDs, Stage 1 personal-only (`oidc:greg`) binding/grants (with zero enabled
     `admin` or `system:*` bindings), a verified personal `oidc:greg` CLI submission path (`kubectl auth whoami`), and
     `Deployment/agents-provider-admission` `/readyz` are all Ready before merging.
   - Enables the 3-file GitOps cutover:
     1. `argocd/applications/agents/values.yaml`: `providerAuthorization.webhook.registerValidatingWebhook: true`.
     2. `argocd/applications/agents/agy-ultra-agent.yaml`: `spec.authorization` (`mode: ofz`,
        `resourceId: agents/agy-ultra`, `account: personal-google-ai`, `allowSwarmDelegation: true`,
        `requireJobRuntime: true`, `protectedVolumes: [agy-ultra-shared-session]`).
     3. `argocd/applications/agents/agy-ultra-admission.yaml`: service-account/controller isolation invariants
        (requiring `spec.authorization.mode == 'ofz'`, `job`-only immutable specs, Swarm ownerRef + Ofz lease for
        controller `AgentRun` creation, and Ofz launch receipt for controller `Job` creation).
   - Argo CD reconciles in strict sync-wave order: Wave `-4` updates `AgentProvider/agy-ultra` (with webhook pods
     already Healthy) -> Wave `-3` registers `ValidatingWebhookConfiguration/agents-provider-authorization`
     (`failurePolicy: Fail`) -> Wave `-2` transitions `agy-ultra-admission.yaml`.
4. **Stage 3 — Post-Cutover Acceptance Verification & Bounded AGY Ultra Swarm Canary:**
   - **Non-mutating admission checks (`--dry-run=server`):**
     - Authorized personal owner (`oidc:greg`) standalone `AgentRun` with a non-`agy-ultra-` name -> admitted.
     - Generic `admin` (`--as=admin`), Argo CD controller (`--as=system:serviceaccount:argocd:argocd-application-controller`),
       and unauthorized user (`--as=oidc:unauthorized`) standalone `AgentRun`, `Swarm`, `pods/exec`, or PVC copy ->
       denied fail-closed.
     - Shared `agents-sa` (`--as=system:serviceaccount:agents:agents-sa`) standalone `agy-ultra` `AgentRun` -> denied
       fail-closed.
   - **Bounded harmless AGY Ultra Swarm canary (existing subscription, zero external writes/mutations):**

     ```yaml
     apiVersion: swarm.proompteng.ai/v1alpha1
     kind: Swarm
     metadata:
       name: agy-ultra-canary-authz
       namespace: agents
     spec:
       coordination:
         title: AGY Ultra Ofz authorization canary
         brief: >-
           Bounded read-only verification canary. Do not edit files, commit, push, or call billable external
           services. Delegate one harmless read-only check to @worker-1 asking it to verify the short git HEAD
           and report "CANARY_OK". Wait for @worker-1's handoff, verify the result on the board, then post your
           final status handoff summarizing both coordinator and worker results and exit cleanly.
         coordinator:
           provider: agy-ultra
           model: gemini-pro-orchestrator-neon
         workers:
           - name: worker-1
             provider: agy-ultra
             model: gemini-pro-orchestrator-neon
             brief: >-
               Read-only canary worker. Do not modify files or run network writes. Wait for the coordinator's
               mention or read the brief, inspect the repository HEAD and AGENTS.md presence, post a concise
               handoff containing "CANARY_OK" and exit cleanly.
         providers:
           - name: agy-ultra
             agentRef: agy-ultra
             models:
               - gemini-pro-orchestrator-neon
     ```

   - **Acceptance verification & cleanup commands (using `--context galactic-oidc`):**
     - Non-mutating `--dry-run=server` checks:
       - `kubectl --context galactic-oidc -n agents apply --dry-run=server -f -` with a standalone `agy-ultra` `AgentRun` (non-`agy-ultra-` name) -> admitted.
       - Repeat with `--as=admin`, `--as=system:serviceaccount:argocd:argocd-application-controller`, `--as=oidc:unauthorized`, and `--as=system:serviceaccount:agents:agents-sa` -> all denied fail-closed.
       - Verify `codex` and `anypi` standalone `--dry-run=server` `AgentRun`s remain admitted.
     - Launch & verify Swarm canary:
       - `kubectl --context galactic-oidc -n agents apply -f canary-swarm.yaml`
       - `agentctl --context galactic-oidc -n agents swarm status agy-ultra-canary-authz`
       - `agentctl --context galactic-oidc -n agents swarm board agy-ultra-canary-authz`
       - Verify coordinator and `worker-1` `AgentRun`s carry `agents.proompteng.ai/provider-auth-lease`, Jobs carry `agents.proompteng.ai/provider-auth-receipt`, `agy-ultra-shared-session` is mounted `readOnly: true`, and the board records delegation and `CANARY_OK` handoff.
       - Exercise recovery/resume (`agentctl --context galactic-oidc -n agents swarm post agy-ultra-canary-authz --text "@worker-1 confirm resume OK"` after worker waits, or verify automatic pod recovery), then verify normal completion.
     - Cleanup & revocation:
       - `kubectl --context galactic-oidc -n agents delete swarm agy-ultra-canary-authz` (automatically revokes the Ofz Swarm grant and leases; confirm zero lingering canary `AgentRun`s/`Job`s/`Pod`s).

## Safe Fail-Closed Rollback

> **CRITICAL:** Never set `registerValidatingWebhook: false` or delete `ValidatingWebhookConfiguration/agents-provider-authorization`
> while the Stage 2 post-cutover `agy-ultra-admission.yaml` policies are active — doing so would leave non-`system:`
> human calls unchecked by Ofz.

Execute rollback in reverse fail-closed order:

1. **Restore static VAP isolation first:** Revert `argocd/applications/agents/agy-ultra-admission.yaml` to the Stage 0
   static owner + `agy-ultra-*` naming VAPs (keeping `agents-swarm`/`agents-provider-admission` reservation) and wait
   for Argo CD to reconcile sync-wave `-2` cleanly.
2. **Revoke active Swarm grants (if disabling Swarm Ultra access):** Call `RevokeAgentProviderGrant` for any active
   `agents/agy-ultra` Swarm grants so in-flight leases and launch receipts immediately fail closed.
3. **Unregister webhook and unset provider authorization:** In a follow-up commit, set
   `providerAuthorization.webhook.registerValidatingWebhook: false` (or `webhook.enabled: false` / `enabled: false`) in
   `argocd/applications/agents/values.yaml` and remove `spec.authorization` from
   `argocd/applications/agents/agy-ultra-agent.yaml`.
4. **Leave additive Ofz schema in place:** Migration `0011_agent_provider_authz.sql` and the `agents_provider` SpiceDB
   definition are strictly additive and safe to leave deployed without destructive database rollback.

## Independence from Durable Execution (`ar-durable-1213`) and Execution Receipts

- `services/agents/src/server/durable-agent-run/*` is not modified. `agents-agy-ultra-workload` preserves
  `RestateDeployment` isolation for `agents-sa` and extends the same reservation to `agents-swarm` and
  `agents-provider-admission`.
- `services/ofz/src/platform/executions.rs` (`RecordPlatformExecution` / `GetPlatformExecution`) and Ofz recovery
  semantics remain completely independent of provider authorization.
