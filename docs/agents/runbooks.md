# Runbooks (Agents)

Status: Current (2026-08-30)

Docs index: [README](README.md)

See also:

- `README.md` (docs index and authority order)
- `designs/handoff-common.md` (source-backed render and live verification commands)
- `ci-validation-plan.md` (chart, CRD, and integration validation)
- `../../docs/release-automation.md` (repository-wide Kargo delivery contract)

## Production delivery (Kargo + Argo CD)

Production Agents is delivered through the `main` build, the `agents-release/agents` Kargo
Warehouse and Stage, and the ApplicationSet-generated `agents` Argo CD Application. Helm is
the renderer inside the GitOps application; it is not a production installation or upgrade
authority.

The production application contract is:

1. Merge the reviewed source change to `main`. The Agents build workflow
   (`.github/workflows/agents-build-push.yml`) builds the controller, control-plane, shell,
   and Codex runner images.
2. Wait for the workflow to finish its complete receipt set. It publishes the four images
   only after their final multi-architecture indexes and provenance annotations are valid.
   Do not select a mutable `latest` tag or create an image tag by hand.
3. The `agents-release/agents` Warehouse accepts only one run-qualified
   `kargo-sha-<source-sha>-run-<github-run-id>` set whose four images share the source,
   run ID, and successful build conclusion. Inspect the `agents-release/agents` Warehouse
   and the resulting Freight before treating promotion as admitted.
4. The automatic `agents-release/agents` Stage validates that all four image tags match,
   writes the promoted digests, source SHA, and CI metadata into
   `argocd/applications/agents/values.yaml` on the generated `kargo/agents` branch, and
   updates the `agents` Argo Application to that generated revision.
5. Wait for Argo to consume the exact `kargo/agents` revision and become `Synced` and
   `Healthy`. Do not edit `argocd/applications/agents/values.yaml` to promote an image,
   push to `kargo/agents`, create a release/deployment PR, use Image Updater, or run a
   manual Argo sync as a substitute for Kargo. The ApplicationSet intentionally leaves
   Agents sync automation manual because the Stage's `argocd-update` step is the deploy
   authority. If the Application remains OutOfSync, repair or retry that promotion step;
   do not bypass it by changing the Application or syncing it manually.
6. Prove the workload and service live. A release is complete only when the promoted
   Freight, generated branch/revision, Argo state, rollout, running image IDs, readiness,
   and a representative AgentRun agree.

Inspect the promotion record and Argo revision:

```bash
kubectl -n agents-release get warehouse/agents stage/agents
kubectl -n agents-release get freight -o wide
kubectl -n agents-release get stage/agents -o yaml
kubectl -n argocd get application/agents \
  -o jsonpath='{.spec.source.targetRevision}{"\n"}{.status.sync.revision}{"\n"}{.status.sync.status}{"\n"}{.status.health.status}{"\n"}'
git ls-remote origin refs/heads/kargo/agents
```

The desired branch must be `kargo/agents`; the Argo status revision must be the generated
Kargo commit, not the preceding `main` merge. If any Warehouse, Freight, Stage, Argo, or
workload gate fails, repair the source-owned failure or re-promote a known-good Freight.
Do not bypass the failed gate with a direct Deployment edit or a manifest bump.

## Production rollout and live proof

Check every enabled production workload and the service contract:

```bash
kubectl -n agents get deploy,svc,pod -o wide
kubectl -n agents rollout status deployment/agents --timeout=5m
kubectl -n agents rollout status deployment/agents-controllers --timeout=5m
kubectl -n agents rollout status deployment/agents-shell --timeout=5m
kubectl -n agents get deploy \
  -o custom-columns='NAME:.metadata.name,IMAGES:.spec.template.spec.containers[*].image'
kubectl -n agents get pod \
  -o custom-columns='NAME:.metadata.name,IMAGE_IDS:.status.containerStatuses[*].imageID'
kubectl get crd agentruns.agents.proompteng.ai orchestrations.orchestration.proompteng.ai \
  implementationspecs.agents.proompteng.ai
```

For the HTTP service, use a read-only port-forward and check both basic and control-plane
readiness. The Service exposes port `80`; the control-plane container listens on its HTTP
port behind that Service.

```bash
kubectl -n agents port-forward service/agents 8080:80
curl -fsS http://127.0.0.1:8080/health | jq
curl -fsS http://127.0.0.1:8080/ready | jq
curl -fsS 'http://127.0.0.1:8080/v1/control-plane/status?namespace=agents' | jq \
  '{runtime_adapters,workflows,agentrun_ingestion,execution_trust,runtime_kits,admission_passports}'
```

Keep the port-forward running while collecting the checks, or run the curls from a
temporary diagnostic Pod. `/ready` and control-plane status are evidence surfaces; they
do not replace an AgentRun proof.

### AgentRun triage access

In `agents`, `codex-auto-ontology-runner` and `agy-ultra` share the dedicated read-only `agentrun-triage` binding
(in addition to `agentrun-cluster-reader`, which excludes Secrets and interactive pod subresources).
Both ServiceAccounts keep `automountServiceAccountToken: false`; their `AgentProvider` workloads opt into
`automountServiceAccountToken: true` so kubelet mounts the in-cluster Kubernetes API token alongside their
independent audience-bound MCP tokens. The shared runner image bundles `kubectl` for read-only cluster, Argo CD,
and Kargo diagnostics.
For personal Antigravity subscription runs (`agy-ultra`), submit through the authorized shared AgentRun API
(`create_agent_run` via signed-in Agents Shell or authenticated `POST /mcp` / `POST /v1/agent-runs`, with no
`workload.image` override), or directly via `agentctl run submit --agent agy-ultra --runtime job`. In `agents`,
GitHub VCS runs (`vcsRef.name: github` on an allowed repo such as `proompteng/lab`) default to
`SecretBinding/agy-ultra-github-token` (`github-token` only; `codex-github-token` still omits `agy-ultra`) without an
explicit `secretBindingRef`; credentialless runs use `vcsPolicy.mode: none` (`--vcs-mode none`). The runner keeps its
read-only session seed, ADC disabled, `job`-only runtime, pinned runner image, immutable spec, and service-account
isolation (no `pods/exec` or PVC copy/snapshot).
The observability proxy at `http://agents-observability-query.agents.svc.cluster.local:8080` accepts only GET requests
to explicit query paths from `agents-auto-ontology-mcp-gateway` and `codex`/`agy-ultra` AgentRun Pods. It sets the
Mimir and Alertmanager tenant to `anonymous`. The dashboards, ingestion, and administration services are not replaced.

For an authorized rollout, promote the Agents image and manifests together through Kargo. Verify the query Deployment
and the two triage NetworkPolicies are present before syncing the reviewed kube-router revision that excludes these
pods from the rollout allow-all. Do not treat the query path as enforced until kube-router applies the exclusion.
The runner policy keeps public egress, DNS, and existing pod-to-pod dependencies outside the observability and ingress
namespaces. If the Kubernetes Service or control-plane endpoint IPs change, update the API rules with the cluster change.

From a fresh run of each provider, confirm that `kubectl -n agents get pods` and a namespaced pod log read succeed.
Confirm that reads of `secrets` and `configmaps`, and access checks for `create pods/exec` and `patch deployments`,
are denied. Make one GET query each to Mimir, Loki, Tempo, and Alertmanager through the proxy. Confirm it refuses
a POST to a query path and a GET to an administrative path. Confirm the original gateway addresses (including tailnet
ingress) are unreachable from those runs, and that GitHub, artifact uploads, and Codex's MCP gateway still work.
To roll back the network changes, restore the previous kube-router safety selector before reverting the Agents revision.
This restores the prior network behavior; remove the triage bindings if revoking the Kubernetes API access.

## Production rollback

Rollback is a Kargo operation. Identify the last known-good Freight and re-promote it
through the `agents-release/agents` Stage. Kargo will regenerate `kargo/agents`, update the
Argo revision, and preserve the source/configuration boundary.

```bash
kubectl -n agents-release get freight -o wide
kubectl -n agents-release get stage/agents -o yaml
kubectl -n argocd get application/agents \
  -o jsonpath='{.spec.source.targetRevision}{"\n"}{.status.sync.revision}{"\n"}'
kubectl -n agents rollout status deployment/agents --timeout=5m
kubectl -n agents rollout status deployment/agents-controllers --timeout=5m
kubectl -n agents rollout status deployment/agents-shell --timeout=5m
```

Do not run `helm rollback`, edit a live Deployment, retag an image, edit the generated
Kargo branch, create a digest/SHA promotion PR, or use a manual Argo sync as the rollback
mechanism. If direct deployment is unavoidable during an authorized incident, record the
incident and exact authorization, keep the action bounded, and restore Kargo control before
normal operations resume.

## Local chart development (non-production)

The following Helm and helper commands are for a disposable kind/minikube or isolated
development cluster only. They do not install, upgrade, promote, or roll back production.

Render and lint the chart locally:

```bash
helm lint charts/agents
helm template agents charts/agents --namespace agents
```

The Application renders `argocd/applications/agents` with Kustomize's Helm integration and
the production overlay. For a source-backed render matching Argo:

```bash
kustomize build --enable-helm argocd/applications/agents > /tmp/agents-rendered.yaml
scripts/agents/validate-agents.sh
```

Update production values only through a reviewed source change. The chart defaults
`controller.jobTtlSecondsAfterFinished` to a safe value; set it to `0` only in local
values when disabling job cleanup is intentional. Runner image precedence remains
`env.vars.AGENTS_AGENT_RUNNER_IMAGE` > `runner.image.*` > chart default.

If `controller.namespaces` spans multiple namespaces or `"*"`, set `rbac.clusterScoped=true`.
Guardrail rules that fail install-time validation:

- Empty scope arrays (`[]`) for any of `controller.namespaces`, `orchestrationController.namespaces`,
  `supportingController.namespaces`
- `['*', ...]` combinations where `*` is mixed with a concrete namespace
- Multiple namespaces with `rbac.clusterScoped=false`
- Explicit single namespace values that do not match `namespaceOverride`/release namespace

Run the namespace validation helper (from `docs/agents/ci-validation-plan.md`) before changing
any of these scope values. Example:

```bash
helm template charts/agents --set namespaceOverride=agents --set-json 'controller.namespaces=["agents"]' --set rbac.clusterScoped=false
helm template charts/agents --set-json 'controller.namespaces=["*"]' --set rbac.clusterScoped=false
helm template charts/agents --set-json 'controller.namespaces=[]'
```

If that helper is unavailable, run the full command list in the validation plan directly.

GitOps rollout notes (native workflow runtime):

- No external workflow engine is required for native AgentRun/OrchestrationRun execution.
- Keep `controllers.enabled`, `controller.enabled`, `orchestrationController.enabled`, and
  `supportingController.enabled` at their defaults unless you are intentionally disabling
  native runtime components.
- To point Codex reruns/system improvements at native orchestration, set
  `agentRuntime.native.rerunOrchestration` and/or `agentRuntime.native.systemImprovementOrchestration`
  (plus the matching `agentRuntime.native.*Namespace` values if needed) in `argocd/applications/agents/values.yaml`.

CI runners use `argocd/applications/agents-ci` to provision the `agents-ci` namespace and RBAC for ARC
so GitHub Actions can execute smoke tests against the chart.

Optional local/break-glass smoke test (not a production release mechanism):

```bash
kubectl -n argocd get applications.argoproj.io agents -o yaml
kubectl -n agents get deploy,svc
kubectl -n agents rollout status deploy/agents --timeout=5m
kubectl get crd | rg agents.proompteng.ai
kubectl -n agents port-forward svc/agents 8080:80
curl -fsS http://localhost:8080/health
# These example resources are disposable smoke fixtures only.
kubectl -n agents apply -f charts/agents/examples/agentrun-sample.yaml
kubectl -n agents apply -f charts/agents/examples/orchestration-sample.yaml
kubectl -n agents apply -f charts/agents/examples/orchestrationrun-sample.yaml
kubectl -n agents wait --for=condition=complete job \
  -l agents.proompteng.ai/agent-run=codex-run-sample --timeout=5m
```

## Smoke test (Kind; local only)

Build and load the slim lifecycle runner into the local Kind cluster before running the smoke script. Pass
`--name <cluster>` to `kind load` if the cluster uses a custom name.

```bash
(
  set -e
  nix build --no-link .#agents-smoke-runner-image
  archive="$(mktemp)"
  trap 'rm -f "$archive"' EXIT
  gzip -dc "$(nix path-info .#agents-smoke-runner-image)" > "$archive"
  kind load image-archive "$archive"
  bun run packages/scripts/src/agents/smoke-agents.ts
)
```

This installs the chart, applies deterministic smoke CRs, submits a multi-step workflow runtime
AgentRun via `agentctl` (kube mode), and validates:

- AgentRun phase transitions Pending → Running → Succeeded.
- Workflow job creation (one Job per step) and Job completion.
- Runtime ref is set to the workflow job runner.

Override `AGENTS_NAMESPACE`, `AGENTS_RELEASE_NAME`, `AGENTS_VALUES_FILE`, `AGENTS_RUN_FILE`,
`AGENTS_RUN_NAME`, `AGENTS_CREATE_NAMESPACE`, or `AGENTCTL_BIN` if needed.
If you do not have an external database handy, set `AGENTS_DB_BOOTSTRAP=true` to spin up a local
Postgres in-cluster and wire `database.url` automatically (or provide `AGENTS_DB_URL` yourself).
For a published slim runner, set `AGENTS_SMOKE_RUNNER_IMAGE` to its `sha-<commit>@sha256:<digest>` image
reference instead of loading the local archive.

## Workflow runtime validation (native)

Confirm the workflow adapter is healthy and no Argo Workflows are required:

```bash
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.runtime_adapters'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.workflows'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.agentrun_ingestion'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.execution_trust'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.runtime_kits'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.admission_passports'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.failure_domain_leases'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.negative_evidence_router'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.action_slo_budgets'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.torghut_action_slo_budgets'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.torghut_consumer_evidence | {evidence_clock_arbiter_id,evidence_clock_custody_status,evidence_clock_custody_ref}'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.ready_action_exchange'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.action_custody_receipts[] | {action_class,decision,blocking_debt_classes,receipt_id}'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.dependency_verdict_exchange | {status,torghut_route_warrant_ref,repair_only_action_classes,held_action_classes,blocked_action_classes}'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.source_serving_contract_verdict_exchange | {status,source_sha,serving_build_commit,missing_contracts,held_action_classes,blocked_action_classes}'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.stage_clearance_packets[] | {stage,action_class,decision,packet_id,fresh_until}'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | jq '.consumer_evidence_leases.action_leases[] | {action_class,decision,fresh_until,grace_until,reason_codes}'
curl -fsS http://localhost:8080/ready | jq '{status, serving_passport_id, runtime_kits, admission_passports}'
kubectl api-resources --api-group=argoproj.io --no-headers || true
kubectl -n agents get workflows.argoproj.io 2>/dev/null || true
```

Expected outcomes:

- `runtime_adapters` contains `workflow` with `status: healthy` and a native runtime message.
- `workflows` includes a bounded rollup with `active_job_runs`, `recent_failed_jobs`,
  `backoff_limit_exceeded_jobs`, and `top_failure_reasons`.
- `agentrun_ingestion` reports the latest AgentRun watch/resync timestamps and stays `healthy` with
  `untouched_run_count: 0` during normal operation.
- `execution_trust` is always present and stays `healthy`; if a swarm freeze TTL has expired without
  reconciliation, it reports `freeze expiry unreconciled` as a degraded repair signal while `/ready`
  stays `200` unless execution trust escalates to `blocked` or `unknown`.
- `runtime_kits` always includes `serving` and `collaboration` classes with stable `runtime_kit_id`,
  `component_digest`, `decision`, and `reason_codes` fields.
- `admission_passports` always includes `serving`, `swarm_plan`, `swarm_implement`, and `swarm_verify`
  consumers, and `/ready.serving_passport_id` matches the `serving` passport from control-plane status.
- `failure_domain_leases.mode` is `shadow` during Phase 0 and includes a `lease_set_digest`, per-domain
  lease `status`, `reason_codes`, and per-action holdback decisions for `dispatch_normal`,
  `dispatch_repair`, `deploy_widen`, `merge_ready`, and Torghut action classes.
- `negative_evidence_router.mode` is `observe`; the router cites design doc 111, current positive/negative evidence
  refs, and the failure-domain lease ids it consumed.
- `action_slo_budgets` includes `serve_readonly`, `dispatch_repair`, `dispatch_normal`, `deploy_widen`, `merge_ready`,
  `torghut_observe`, `paper_canary`, `live_micro_canary`, and `live_scale` budgets with `fresh_until` no more than the
  status evidence window.
- `torghut_action_slo_budgets` is the filtered consumer view for Torghut sizing decisions. Read-only
  `torghut_observe` can remain allowed while stale market context, open quant alerts, or readiness debt hold/block
  paper and live capital budgets.
- `torghut_consumer_evidence.evidence_clock_custody_status` follows design doc 188. If the Torghut evidence-clock
  arbiter omits a Jangar custody ref but Jangar has a fresh local Torghut stage-clearance packet, the status is
  normalized to `blocked` or `stale` with `evidence_clock_custody_ref` set to that packet id. `missing` means no local
  packet is available. Capital actions still require `allow` verdicts and non-zero Torghut notional before widening.
- `repair_warrant_exchange.mode` is `observe`; active warrants are zero-notional repair permissions only and include
  `warrant_id`, `repair_code`, `admission_state`, `fresh_until`, validation refs, closure requirements, and rollback
  target. Paper/live gates must remain held or blocked until the matching repair warrant closes inside a fresh evidence
  epoch.
- `repair_warrant_exchange.schedule_debt_window` nets a failed schedule attempt only when a later success has the same
  lane, source ref, image ref, and objective ref. Unmatched failures stay open; if open errors outnumber successes by
  more than two, new repair warrants move to `observe_only`.
- `/ready.revenue_repair_settlement_custody` is the bounded hot-path custody object for design doc 200. It must cite
  the current Torghut alpha-readiness conveyor when available, deny active no-delta or nonzero-notional repair repeats,
  and conservatively report missing stage/source proof as hold reasons because `/ready` does not collect full status.
- `ready_action_exchange.mode` is `observe`; it points to the current `action_custody_receipts` and summarizes which
  action classes are `allow`, `repair_only`, `hold`, or `block`.
- `action_custody_receipts` cite design doc 183 and wrap material verdicts, controller witness, source rollout truth,
  route-stability contracts, retained workflow failure debt, and Torghut consumer/profit-window evidence.
  `serve_readonly` may remain `allow` while `dispatch_normal`, `deploy_widen`, `merge_ready`, and capital actions are
  held or blocked.
- Controller-process heartbeat rows are positive authority only when the component is enabled in that process. Disabled
  rows are intentionally skipped so a serving or alternate controller process cannot overwrite the current
  `agents-controllers` ingestion witness; missing or stale rows still keep normal dispatch in repair/hold.
- `dependency_verdict_exchange` cites design doc 186 and exposes the Torghut route-warrant dispatch verdicts.
  Read-only service may stay `allow`; bounded repair is only `repair_only` when a fresh Torghut warrant names
  zero-notional repair packets and target value gates. `implement`, `deploy_widen`, `merge_ready`, paper, and live
  support remain held or blocked while the warrant is missing, stale, repair-only, zero-candidate, or capital-unsafe.
- `source_serving_contract_verdict_exchange` cites design doc 187 and exposes source-serving proof in observe mode.
  Read-only service may stay `allow`; `dispatch_repair` is only `repair_only` when retained source CI, source/GitOps
  revision, serving build commit, and required contract canaries are current. `deploy_widen`, `merge_ready`, paper,
  and live support remain held or blocked while the serving build commit, image digest, or contract set is missing or
  contradicts the promoted source.
- `stage_clearance_packets` cite design doc 184 and include `packet_id`, `decision`, `fresh_until`, and reason codes
  for scheduled `discover`, `plan`, `implement`, and `verify` launches. During the shadow rollout, schedule-runner pods
  stamp the current packet ID and decision onto launched AgentRuns via
  `swarm.proompteng.ai/stage-clearance-packet-id` and `swarmStageClearancePacketId`, and stamp
  `swarmDependencyVerdictId` when the packet cites a current dependency verdict. A launch without those fields is not
  acceptable green rollout evidence for Torghut-facing work.
- `consumer_evidence_leases` cites design doc 129 and exposes compact Torghut-facing action leases. `serve_readonly`
  and `torghut_observe` may remain allowed while `dispatch_normal` is `repair_only` for controller witness debt, and
  `paper_canary`, `live_micro_canary`, and `live_scale` must stay held or blocked when forecast, schema, rollout, or
  Jangar evidence is stale. `allow_grace` is operational-only; it is never capital approval.
- `clearance_market_ledger.stage_admission` cites design doc 185 and is authoritative for scheduler hold mode. When a
  stage admission is `hold`, `repair_only`, or `block`, the controller removes the schedule runner resources before
  they can create a doomed AgentRun, and the held status must include the `clearanceMarketLedgerId`,
  `clearanceMarketStageAdmissionId`, `clearanceMarketStageDecision`, and selected repair lot. Fire-time schedule
  runners apply the same check before creating an AgentRun and stamp the corresponding
  `swarmClearanceMarket*` parameters on launches that remain admitted.
- `stage_credit_ledger` cites design doc 187 and prices scheduled stages before they spend runner slots. In observe
  mode it must expose per-stage `available_credit`, `minimum_spend`, `decision`, `reason_codes`, selected repair lot,
  and any open `runner_slot_futures`. Fire-time schedule runners refresh that payload and stamp admitted launches with
  `swarmStageCreditLedgerId`, `swarmStageCreditAccountId`, `swarmRunnerSlotFutureId`, and
  `swarmStageCreditDecision` in addition to the existing stage-clearance and clearance-market stamps. If the ledger is
  moved to `hold` or `enforce`, a missing, stale, or non-open runner-slot future fails closed before AgentRun creation;
  in `observe` or `shadow`, the runner records warnings and keeps the current non-enforcing behavior. Rollback is
  `JANGAR_STAGE_CREDIT_LEDGER_MODE=observe`, then `JANGAR_STAGE_CREDIT_LEDGER_ENABLED=false` only if the payload itself
  is breaking status generation.
- `evidence_pressure_ledger` cites design doc 188 and prices the proof transport path before stage credit is spent.
  It is observe-only by default and appears on both `/ready` and `/v1/control-plane/status`. Watch 429s,
  controller replica splits, metrics-sink failures, GitHub missing-ref suppressions, database proof gaps, and Torghut
  freshness debt become pressure sources with TTLs. Use `watch_backoff_policy.state`, `scheduler_handoff`, and
  `deployer_handoff` to explain whether `dispatch_normal`, `deploy_widen`, or `merge_ready` is held by evidence
  pressure. Rollback is `JANGAR_EVIDENCE_PRESSURE_LEDGER_MODE=observe`, then
  `JANGAR_EVIDENCE_PRESSURE_LEDGER_ENABLED=false` only if the payload itself is malformed.
- If collaboration is degraded or blocked because a runtime helper is missing, `/ready` stays `200` as
  long as the `serving` passport is still `allow` or `degrade`; the blocked `swarm_*` passport surfaces
  the missing component in `reason_codes`.
- The Argo Workflows resource check returns empty output (no CRD or no workflows).

Workspace storage proof uses the same Kubernetes client path as the supporting controller. If a workspace-backed run is
stuck before dispatch, verify the PVC directly through the least-privilege API surface:

```bash
kubectl -n agents get pvc -l workspaces.proompteng.ai/workspace
kubectl -n agents get workspaces.workspaces.proompteng.ai
```

Expected outcomes:

- each active `Workspace` has a same-named PVC labeled `workspaces.proompteng.ai/workspace=<workspace-name>`;
- `Workspace.status.phase=Ready` requires the backing PVC to be `Bound`;
- an `unsupported kubernetes resource: persistentvolumeclaim` controller log means the Agents controller image is missing the
  first-class PVC resource alias and should be rolled back or upgraded before relying on storage proof.

During shadow lease synthesis, treat `failure_domain_leases.holdbacks[]` as deployer evidence, not an
admission switch. A `hold` decision with `database.service_refused`, `database.pod_disruption_target`,
`route.unreachable`, `registry.image_pull_timeout`, `storage.mount_conflict`, or
`workflow_artifact.configmap_missing` means normal dispatch or rollout widening should stay manual-held
until the next lease set supersedes it with fresh evidence. Rollback is to keep lease enforcement disabled
and use the existing dependency quorum/runtime passport gates while preserving the lease digest in the PR or
handoff notes.

During negative-evidence router observe mode, treat `action_slo_budgets[]` as an operator/deployer contract rather than
an admission switch. A retained historical failed AgentRun should not block `serve_readonly` or bounded
`dispatch_repair`. Current controller probe failures should reduce `dispatch_normal`; rollout ambiguity should hold
`deploy_widen`; stale market context or open quant alerts should hold or block Torghut capital budgets while preserving
`torghut_observe`. Rollback is to keep enforcement disabled and fall back to failure-domain leases plus dependency
quorum while preserving the emitted `router_epoch_id` and evidence refs.

During repair-warrant exchange observe mode, treat `active_warrants[]` as Jangar-issued repair authority, not a capital
approval. A warrant may admit one bounded zero-notional repair dispatch, but `paper_canary`, `live_micro_canary`, and
`live_scale` still require closed warrant evidence plus the existing proof-floor, observation-epoch, and settlement
gates. Rollback is to ignore the `repair_warrant_exchange` material-action evidence refs and continue using
dependency quorum, negative-evidence budgets, action clocks, and admission passports.

During action-custody observe mode, treat `ready_action_exchange` and `action_custody_receipts[]` as the operator index
for the strongest currently applicable gate. A receipt can hold deploy or merge even when Argo and pods are healthy if
controller witness, retained failure debt, route custody, or Torghut profit-window evidence is missing. Rollback is to
ignore the custody projection and continue using material-action verdicts, route-stability escrow, repair-warrant
exchange, runtime passports, and Torghut proof-floor/notional gates.

If a cross-swarm stage refuses launch before NATS collaboration initialization, verify the passport debt first:

```bash
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | \
  jq '.admission_passports[] | select(.consumer_class=="swarm_implement")'
curl -fsS http://localhost:8080/v1/control-plane/status?namespace=agents | \
  jq '.runtime_kits[] | select(.kit_class=="collaboration")'
```

Expected outcomes:

- a blocked or held `swarm_implement` passport cites the collaboration `runtime_kit_id` in
  `required_runtime_kits`.
- the collaboration runtime kit points at the missing component through `reason_codes` and
  `components[].evidence_ref` (for example `runtime_kit_component_missing:codex_nats_publish` with the
  checked helper paths).
- Agents-owned schedule reconciliation fails closed before creating AgentRuns when a launch-capable swarm runner manifest
  lacks its passport stamp, when the current passport is not allowed or fresh, or when the current runtime-kit/proof
  evidence is unhealthy. Stale template stamps are rehydrated from current status before AgentRun creation rather than
  treated as a launch failure. Rehydrated launches also carry `swarmRuntimeAdmissionDesignRef` and
  `swarmRuntimeProofDesignRef` so handoffs can prove the runtime contract that admitted the run.
- stage-clearance packet stamping and hold behavior are configured in the Agents controller/runtime admission path, not
  by Jangar deployment env. Roll back through the Agents GitOps values or by reverting the incompatible Agents runtime
  admission change, then redeploy and re-check the same passport ids.

Jangar deploy verification now checks the same passport surface after rollout digest checks:

```bash
bun run packages/scripts/src/jangar/verify-deployment.ts \
  --require-synced \
  --expected-revision "$(git rev-parse HEAD)" \
  --expected-revision-mode ancestor
```

Expected outcomes:

- the verifier prints the admitted passport ids, runtime-kit set digest set, and runtime-kit image refs for
  `serving`, `swarm_plan`, and `swarm_implement`;
- verification fails if any required passport is stale, missing, held, blocked, or backed by a runtime kit whose
  `image_ref` does not include the promoted digest from `argocd/applications/jangar/kustomization.yaml`;
- emergency rollback for deploy verification only is `--skip-admission-passport-verification` or
  `JANGAR_VERIFY_ADMISSION_PASSPORTS=false`; leave `/ready` and status passport projections enabled while debugging.

## Native workflow smoke test

Run the [chart's kind quickstart](../../charts/agents/README.md#start-here) in a disposable local cluster. It submits
a native workflow AgentRun using the runner image's fake Codex app-server and verifies completion without Codex or
GitHub credentials. For a real VCS-backed run, follow the [AgentRun creation guide](agentrun-creation-guide.md) in an
authorized repository and namespace.

## Codex reruns/system improvements (native)

- Configure Codex reruns through `agentRuntime.native.rerunOrchestration` and
  `agentRuntime.native.rerunOrchestrationNamespace` in the Agents Helm values.
- Jangar system-improvement consumers may still set `AGENTS_SYSTEM_IMPROVEMENT_ORCHESTRATION` and
  `AGENTS_SYSTEM_IMPROVEMENT_ORCHESTRATION_NAMESPACE`.
- Ensure the referenced Orchestration exists and watch OrchestrationRun status for progress.

## Torghut v3 orchestration guard checks

- Source templates:
  - `docs/torghut/design-system/v3/full-loop/templates/agentruns.yaml`
  - `docs/torghut/design-system/v3/full-loop/templates/orchestration-policy.yaml`
  - `docs/torghut/design-system/v3/full-loop/templates/orchestration-observability.yaml`
- Validate stage transition guard decisions before advancing a candidate:

```bash
cd services/torghut
uv run python scripts/orchestration_guard.py check-transition \
  --state artifacts/orchestration/candidate-state.json \
  --candidate-id cand-abc123 \
  --run-id run-abc123 \
  --from-stage gate-evaluation \
  --to-stage shadow-paper \
  --previous-artifact artifacts/gates/cand-abc123/report.json \
  --previous-gate-passed \
  --risk-controls-passed \
  --execution-controls-passed \
  --mode gitops
```

- Evaluate retry/pause behavior after a stage failure:

```bash
cd services/torghut
uv run python scripts/orchestration_guard.py evaluate-failure \
  --state artifacts/orchestration/candidate-state.json \
  --stage candidate-build \
  --failure-class transient \
  --attempt 2
```

- Use emergency mode only for ticketed incidents. Mutable actions remain GitOps-first by default.

## Stuck AgentRun

- Check status/conditions: `kubectl -n agents get agentrun <name> -o yaml`
- If runtimeRef exists, check runtime object (job/workflow).
- If no runtimeRef, inspect Jangar logs for submission errors.

## Failed Integration Sync

- Inspect ImplementationSource status.
- Check credentials secret exists and is valid.
- Verify webhook delivery logs and signature headers.

## Memory Outage

- Check Memory status and connection secret.
- Failover to alternative Memory (set default).
- Re-run failed AgentRuns.

## CRD Missing

- Confirm the Argo Application is present and consuming the expected Kargo revision:

  ```bash
  kubectl -n argocd get application/agents \
    -o jsonpath='{.spec.source.targetRevision}{"\n"}{.status.sync.status}{"\n"}{.status.health.status}{"\n"}'
  kubectl get crd | rg 'agents\.proompteng\.ai|orchestration\.proompteng\.ai|workspaces\.proompteng\.ai'
  ```

- If the production Application is missing or out of sync, repair the ApplicationSet,
  Kargo Stage, or generated `kargo/agents` branch through reviewed GitOps changes. Do
  not reinstall the production chart with Helm or apply generated CRD YAMLs directly.
- For a disposable local cluster, render the chart with `helm template` or rerun the
  local smoke helper after correcting the source inputs.

## Diagram

```mermaid
flowchart TD
  Source["Merge reviewed change to main"] --> Build["agents-build-push: four images + receipt set"]
  Build --> Warehouse["agents-release/agents Warehouse creates Freight"]
  Warehouse --> Stage["agents Stage validates and promotes"]
  Stage --> Branch["Kargo writes kargo/agents + updates Argo revision"]
  Branch --> Argo["Argo agents Synced/Healthy"]
  Argo --> Live["Rollout + readiness + live AgentRun proof"]
  Live --> Rollback["Rollback: re-promote known-good Freight"]
```
