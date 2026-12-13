# Provider Authorization for AgentRuns and Native Swarms

This document describes the provider-neutral authorization architecture for sensitive `AgentProvider` resources (starting
with `agents/agy-ultra`), its enforcement boundaries across Ofz and Kubernetes admission, explicit deployment
prerequisites, staged fail-closed rollout, and safe rollback.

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
- **Open providers remain unaffected.** Providers that omit `spec.authorization` or set `spec.authorization.mode: none`
  (such as `codex` and `anypi`) continue using existing namespace RBAC and control-plane flows without calling Ofz.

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
- **Database schema (`services/ofz/migrations/0010_agent_provider_authz.sql`):** Adds `ofz.principal_bindings`,
  `ofz.agent_provider_grants`, and `ofz.agent_provider_leases` with zero seeded production bindings or grants.
- **RPC surface (`proto/proompteng/authz/v1/platform.proto`):**
  - `AuthorizeAgentProvider` (7 fail-closed stages below)
  - `RevokeAgentProviderGrant` (cascading revocation of grants and descendant leases/receipts)
  - `PutPrincipalBinding` (fresh-MFA `platform.administration` management of verified external principal -> Ofz human
    bindings; rejects reserved control-plane service accounts)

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
providers. Workflow runtime reconciliation (`workflow-reconciler.ts`) fails closed with `ProviderRuntimeNotAllowed` for
providers with `requireJobRuntime: true`.

## Deployment Prerequisites and Required Approvals

No production bindings, grants, cluster modifications, or live policy changes are applied by this branch. Before enabling
`providerAuthorization` in production, complete and review these explicit prerequisites:

1. **Code & Policy Review Approval:** Review and merge the Ofz schema/policy/migration changes, SPIRE `ClusterSPIFFEID`
   additions (`argocd/applications/spire-server/values.yaml`), `ofz-api` NetworkPolicy ingress
   (`argocd/applications/ofz/control-plane/network-policy.yaml`), Agents webhook/controller/swarm changes, and admission
   manifest updates.
2. **Ofz Release & Database Migration:** Promote the new `ofz` image through normal release automation (`main` -> CI ->
   Kargo -> Argo CD) so migration `0010_agent_provider_authz.sql`, the updated `schema.zed`/`policies.json`/`services.json`,
   and `ofz-api` NetworkPolicy ingress from namespace `agents` (`agents-provider-admission`, `agents-controllers`,
   `agents-swarm`) are active.
3. **SPIRE Workload Identity Provisioning:** Reconcile `spire-server` so X.509 SVIDs are issued to:
   - `spiffe://proompteng.ai/ns/agents/sa/agents-provider-admission`
   - `spiffe://proompteng.ai/ns/agents/sa/agents-sa` (scoped strictly to `app.kubernetes.io/name=agents-controllers`,
     container `agents-controllers` — never `agents` control-plane pods)
   - `spiffe://proompteng.ai/ns/agents/sa/agents-swarm` (container `coordination`)
4. **Reviewed Human Principal Bindings & Provider Grants (Platform Admin Approval):** With fresh MFA, a platform
   administrator must:
   - Bind approved human Kubernetes principals to their Ofz human IDs via `PutPrincipalBinding` (e.g.,
     `issuer_namespace: "kubernetes"`, `principal: "oidc:greg"` and/or `principal: "admin"` as explicitly approved).
   - Grant approved SpiceDB tuples on `agents_provider:agents/agy-ultra` (`user`, `delegator`, `interactive_user`,
     `administrator`) for the approved owner human ID.
   - Confirm `ofz.principal_bindings` contains zero entries for `agents-sa`, `agents-swarm`, or
     `agents-provider-admission`.
5. **cert-manager Webhook Certificate Readiness:** Confirm cert-manager and cainjector are healthy in the cluster before
   enabling `providerAuthorization.webhook.enabled: true` so `Certificate/agents-provider-admission-tls` and
   `cert-manager.io/inject-ca-from: agents/agents-provider-admission-tls` populate cleanly.

## Staged Fail-Closed Rollout

Roll out in stages so naming-based authorization and blanket Swarm exclusion are replaced **only after** the fail-closed
webhook is live and serving:

1. **Stage 0 — Ofz & SPIRE Foundation:**
   - Release Ofz (migration `0010`, updated schema/policies/services, `ofz-api` NetworkPolicy) and `spire-server`
     `ClusterSPIFFEID` entries.
   - Verify `ofz-api` readiness, migration version `9` applied, and `spire-server` entries active.
   - Existing `agy-ultra` standalone behavior is completely unchanged at this stage.
2. **Stage 1 — Principal Binding & SpiceDB Grants:**
   - Execute reviewed `PutPrincipalBinding` calls and SpiceDB `agents_provider:agents/agy-ultra` grants.
   - Audit-verify `ofz.audit` receipts and confirm zero grants exist for unauthorized humans or control-plane SAs.
3. **Stage 2 — Agents Webhook & Zero-Window Cutover (Argo CD Sync Waves):**
   - Promote the new `agents-controller` and `agents-control-plane` images via Kargo.
   - Argo CD reconciles `argocd/applications/agents/` in strict sync-wave order:
     - **Wave `-10`:** Updates `agentproviders.agents.proompteng.ai` CRD with `spec.authorization`.
     - **Wave `-5`:** Creates `provider-admission-certificate` self-signed CA + `ServiceAccount`, `ClusterRole`,
       `ClusterRoleBinding`, `Service`, and `NetworkPolicy` for `agents-provider-admission`.
     - **Wave `-4`:** Issues `Certificate/agents-provider-admission-tls`, deploys `Deployment/agents-provider-admission`
       (2 HA replicas + PDB, SPIRE CSI mount), and updates `AgentProvider/agy-ultra` with `spec.authorization.mode: ofz`
       (permitted for Argo CD under the existing VAP). Argo CD waits for `Deployment/agents-provider-admission` to become
       Healthy before advancing.
     - **Wave `-3`:** Activates `ValidatingWebhookConfiguration/agents-provider-authorization` (`failurePolicy: Fail`)
       pointing to the already-Healthy webhook Pods.
     - **Wave `-2`:** Transitions `ValidatingAdmissionPolicy` (`agy-ultra-admission.yaml`) to remove `agy-ultra-*`
       naming requirements and allow controller Swarm-leased `AgentRun` creation and launch-receipted `Job` creation.
     - **Wave `0`:** Rolls out `Deployment/agents-controllers`, `Deployment/agents-swarm`, and `Deployment/agents` with
       SPIFFE CSI mounts and Ofz enforcement.
4. **Stage 3 — Post-Cutover Acceptance Verification:**
   - Authorized owner submits a standalone `agy-ultra` `AgentRun` with a non-`agy-ultra-` name -> admitted, launched with
     `agents.proompteng.ai/provider-auth-receipt`, mounts `agy-ultra-shared-session` read-only.
   - Unauthorized user attempting standalone `agy-ultra` run, Swarm creation, `pods/exec`, or PVC copy -> denied fail-closed.
   - Shared `agents-sa` attempting standalone `agy-ultra` run or control-plane submission -> denied fail-closed.
   - Owner-authorized `agy-ultra` Swarm -> coordinator & workers launch with single-assignment Ofz leases; `add`, allowed
     `model` switch, `resume`, and runner delegation succeed; out-of-scope model reassignment and post-revocation actions
     fail closed.
   - Normal cleanup (`foregroundDeletion`, terminal run deletion, Swarm member replacement/kill) succeeds.
   - `codex` and `anypi` standalone and Swarm workflows remain unaffected.

## Safe Fail-Closed Rollback

> **CRITICAL:** Never delete `ValidatingWebhookConfiguration/agents-provider-authorization` while the post-cutover
> `agy-ultra-admission.yaml` policies are active — doing so would leave non-`system:` human calls unchecked by Ofz.

Execute rollback in reverse fail-closed order:

1. **Restore static VAP isolation first:** Revert `argocd/applications/agents/agy-ultra-admission.yaml` to the previous
   static owner + `agy-ultra-*` naming VAPs and wait for Argo CD to reconcile sync-wave `-2` cleanly.
2. **Revoke active Swarm grants (if disabling Swarm Ultra access):** Call `RevokeAgentProviderGrant` for any active
   `agents/agy-ultra` Swarm grants so in-flight leases and launch receipts immediately fail closed.
3. **Disable webhook and Ofz provider config:** In a follow-up commit, set `providerAuthorization.webhook.enabled: false`
   and `providerAuthorization.enabled: false` in `argocd/applications/agents/values.yaml` and remove `spec.authorization`
   from `argocd/applications/agents/agy-ultra-agent.yaml`.
4. **Leave additive Ofz schema in place:** Migration `0010_agent_provider_authz.sql` and the `agents_provider` SpiceDB
   definition are strictly additive and safe to leave deployed without destructive database rollback.

## Independence from Durable Execution (`ar-durable-1213`) and Execution Receipts

- `services/agents/src/server/durable-agent-run/*` is not modified. `agents-agy-ultra-workload` preserves
  `RestateDeployment` isolation for `agents-sa` and extends the same reservation to `agents-swarm` and
  `agents-provider-admission`.
- `services/ofz/src/platform/executions.rs` (`RecordPlatformExecution` / `GetPlatformExecution`) and Ofz recovery
  semantics remain completely independent of provider authorization.
