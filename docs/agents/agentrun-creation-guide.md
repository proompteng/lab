# AgentRun Creation Guide (Prompt Contract)

Status: Current (2026-03-04)

Docs index: [README](README.md)

## Purpose

Create AgentRuns that actually execute the intended ImplementationSpec without accidentally narrowing scope (for example,
turning a “ship code + chart” task into a docs-only PR).

This guide focuses on prompt precedence and the minimum fields needed for reliable runs.

## Implementation Source Is Provenance

`implementation.inline.source` records the task's external identity. It does not configure a
webhook, authorize a workspace, or select a team/project. Keep it to the generic contract:

```yaml
source:
  provider: linear
  externalId: PROOMPT-123
  url: https://linear.app/proompteng/issue/PROOMPT-123/example
```

Agents enforce `Agent.spec.security.allowedImplementationSourceProviders` at API admission and
again in direct Job and Workflow reconciliation. Public provider webhooks belong to Froussard after
cutover; `/v1/implementation-sources/webhooks/{provider}` returns `410 Gone` only when
`AGENTS_IMPLEMENTATION_SOURCE_WEBHOOKS_GONE=true` after the Froussard canary succeeds.

The opt-in `codex-linear-agent` additionally binds the source issue to a restricted Linear MCP
surface. Its projected workload-identity token contains no Linear credential. See
[`linear-mcp.md`](linear-mcp.md) for the policy and canary contract.

## Prompt Source Rules (No Run-Level Overrides)

The Codex runner ultimately receives a single “user prompt” string in the generated run payload (`run.json.prompt`).

Allowed sources (highest first):

1. `ImplementationSpec.spec.text` (when `spec.implementationSpecRef` is used)
2. `AgentRun.spec.implementation.inline.text` (when inline implementations are used)

Disallowed:

- `AgentRun.spec.parameters.prompt`
- `AgentRun.spec.workflow.steps[].parameters.prompt`

`parameters.prompt` is rejected at API/controller validation time and CRD validation. Use
`ImplementationSpec.spec.text` as the task source of truth.

## Minimal AgentRun (Reference An ImplementationSpec, No Prompt Override)

Example: run an existing `ImplementationSpec` and let the spec’s `text` drive the work.

```yaml
apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  name: leader-election-implementation-20260207-run
  namespace: agents
spec:
  agentRef:
    name: codex-agent
  implementationSpecRef:
    name: leader-election-design-20260207
  ttlSecondsAfterFinished: 7200
  goal:
    objective: Implement leader election end to end and verify the chart/runtime rollout path.
    tokenBudget: 64000
  parameters:
    repository: proompteng/lab
    base: main
    head: codex/agents/leader-election-implementation-20260207
    stage: implementation
  runtime:
    type: workflow
  secrets:
    - codex-github-token
    - codex-openai-key
  workflow:
    steps:
      - name: implement
        parameters:
          stage: implement
        timeoutSeconds: 7200
  workload:
    resources:
      requests:
        cpu: 500m
        memory: 1024Mi
```

Notes:

- The `head` branch must be writable by the configured VCS provider and should follow the repo’s conventions
  (this repo typically uses `codex/...` prefixes).
- For design-doc implementation runs, prefer a single workflow step named `implement`. Add a separate `plan` step only
  when you need a distinct planning artifact.
- Secrets are cluster- and provider-specific. If you reference a Secret (directly or via `systemPromptRef`) it must be
  allowed by policy and often must be listed in `spec.secrets` (see `docs/agents/rbac-matrix.md`).
- Codex provider images include the official Alpaca MCP server. Runs that need Alpaca tools should list an allowed
  secret such as `alpaca-mcp` in `spec.secrets`; the secret must provide `ALPACA_API_KEY` and `ALPACA_SECRET_KEY`.
- `ttlSecondsAfterFinished` is a top-level `AgentRun.spec` field (see `charts/agents/crds/agents.proompteng.ai_agentruns.yaml`).
  Do not put TTL under `spec.runtime.config` unless a specific runtime explicitly documents it.
- The controller also runs a bounded namespace retention sweep. `ttlSecondsAfterFinished: 0` disables normal per-run TTL,
  but production can still apply `controller.agentRunRetentionZeroTtlMaxSeconds` as a safety cap for old terminal runs.
  Use annotation `agents.proompteng.ai/retain: "true"` only for rare terminal runs that must be retained beyond that cap.
- `goal` is a top-level `AgentRun.spec` object. Use `goal.objective` for the persistent Codex goal and optional
  `goal.tokenBudget` for an explicit positive token budget. Do not encode the first-class goal as
  `parameters.prompt`.
- Keep `metadata.name` short enough for label propagation. The controller writes
  `agents.proompteng.ai/agent-run=<run-name>` labels, so names longer than 63 characters can fail reconciliation.
- Prefer omitting `spec.workload.image` unless you intentionally pin a known-good runner image.

## Run Antigravity With Personal Google AI

The default operator submission path for `agy-ultra` in `agents` is the authorized shared AgentRun API
(`POST /v1/agent-runs` or MCP `create_agent_run`). Per `#17480` (`96f3d98b19`), `AgentProvider/agy-ultra` runs with
`spec.authorization.mode: none` and `protectedVolumes: [agy-ultra-shared-session]` (workload-isolated mode, not Ofz
mode). Shared API submissions are allowed for authenticated callers with `create agentruns` RBAC in `agents`:

- **Signed-in Agents Shell** (`https://agents-shell.proompteng.ai/mcp` or `agents-shell-tunnel`): calls `create_agent_run`
  using its rotating projected ServiceAccount token (`agents.proompteng.ai/agent-run-submit`).
- **Authenticated Agents control-plane MCP** (`https://agents.k8s.proompteng.ai/mcp` with
  `Authorization: Bearer $AGENTCTL_TOKEN`): forwards the caller's HTTP `Authorization` header to `POST /v1/agent-runs`.
  Plaintext URL-only `/mcp` registrations send no bearer header and fail closed with HTTP `401`
  (`Kubernetes bearer token required to submit workload-isolated provider agy-ultra`).
- **Direct HTTP API** (`POST /v1/agent-runs` with `Idempotency-Key` and `Authorization: Bearer <k8s-token>`).

Minimal MCP `create_agent_run` GitHub VCS dry-run payload (`runtime` defaults to `{ type: "job" }` when omitted; omit
`workload.image` to keep the pinned runner image; `secretBindingRef` defaults to `agy-ultra-github-token` for
`agents/agy-ultra` with `vcsRef.name: "github"` on an allowed repository such as `proompteng/lab`):

```json
{
  "deliveryId": "agy-ultra-dry-run-1",
  "dryRun": true,
  "payload": {
    "namespace": "agents",
    "agentRef": { "name": "agy-ultra" },
    "implementation": {
      "text": "Reply with exactly AGY_READY. Do not use tools."
    },
    "parameters": {
      "repository": "proompteng/lab"
    },
    "runtime": { "type": "job" },
    "vcsRef": { "name": "github" },
    "vcsPolicy": { "required": true, "mode": "read-write" }
  }
}
```

Workload isolation remains enforced on every submission:

- `spec.runtime.type` must be `job` (workflow runs are rejected).
- `spec.workload.image` overrides are rejected so the pinned runner image is used.
- `AgentRun.spec` is immutable on `UPDATE`.
- `agy-ultra-shared-session` must be mounted `readOnly: true` on the `agy-ultra` runner `ServiceAccount`.
- Service accounts cannot run `pods/{exec,attach,portforward,proxy,ephemeralcontainers}` or copy/snapshot
  `agy-ultra-shared-session`.
- Unauthenticated callers, runner steering tokens, unrelated service accounts, and principals without
  `create agentruns` RBAC in `agents` are denied (`401`/`403`).

**VCS and `SecretBinding` rule:** `SecretBinding/agy-ultra-github-token` (`argocd/applications/agents/agy-ultra-secretbinding.yaml`)
authorizes only `Agent/agy-ultra` in namespace `agents` to use `github-token`. When an authenticated `POST /v1/agent-runs`,
`POST /mcp`, or signed-in Agents Shell `create_agent_run` request targets `agents/agy-ultra` with `vcsRef: { name: "github" }`
(token auth using `github-token`), no explicit `secrets` or `secretBindingRef`, and a repository allowed by
`VersionControlProvider/github` (such as `proompteng/lab`), the submission API defaults `secretBindingRef` to
`agy-ultra-github-token` and still runs full `SecretBinding` and repository policy validation. The existing
`SecretBinding/codex-github-token` still omits `agy-ultra` and must not be reused for it. Explicit `secretBindingRef`
values are always validated as-is, and no default is inferred for arbitrary `secrets`, other agents, other namespaces,
or non-GitHub VCS providers. For credentialless runs, set `vcsPolicy: { required: false, mode: "none" }`.

Direct Kubernetes submission remains available as an alternative:

```bash
agentctl --kube --context galactic-tailscale -n agents run submit \
  --agent agy-ultra --runtime job --vcs github --repo proompteng/lab \
  --inline-prompt 'Open a bounded PR for the requested change.' --wait

# Credentialless run without VCS:
agentctl --kube --context galactic-tailscale -n agents run submit \
  --agent agy-ultra --runtime job --vcs-mode none \
  --inline-prompt 'Reply with exactly AGY_READY. Do not use tools.' --wait
```

The Ofz authorization flow documented in [provider-authorization.md](provider-authorization.md) applies only when an
`AgentProvider` explicitly sets `spec.authorization.mode: ofz`.

The `agy-ultra-shared-session` claim holds the personal Antigravity OAuth sign-in. Jobs mount the claim read-only and copy
the session into their own writable CLI home before launch. Each job can refresh its access token in that home.
Ultra runs count toward the same active-run limits as other Agents. The [shared configuration](../../argocd/applications/agents/values.yaml)
allows 96 active runs per Agent, 112 per namespace, and 160 across the cluster. Parallel Ultra runs also share the owner's
subscription quota.
If Google revokes the session, use `agy acp --login` in an owner-controlled terminal and install the resulting
`~/.gemini/antigravity-cli/antigravity-oauth-token` as `antigravity-oauth-token` on the claim with mode `0600`.
Pause new Ultra submissions while replacing the seed. Flush the file and verify authentication from a fresh pod
before resuming runs. Keep the token out of logs, run specifications, and Git.

For rollout acceptance, verify a new Job uses the `agy-ultra` workload service account, mounts the claim, and answers a
prompt without Cloud ADC or a Gemini API key. Run two fresh Jobs concurrently and verify that each answers and can
refresh an expired access token using its own home.

### Retaining Selected Artifacts Without Pod S3 Credentials

To privately retain selected files staged outside Git without mounting the `agents-artifacts` secret into runner Pods,
declare them per run in the operator-owned `spec.parameters.outputArtifacts` JSON array (and optionally require
`outputArtifacts` in `ImplementationSpec.spec.contract.requiredKeys`):

```yaml
parameters:
  outputArtifacts: >-
    [
      {
        "name": "canonical-scores",
        "path": "/tmp/handoff/canonical-scores.json",
        "key": "canonical-scores.json"
      }
    ]
```

The controller scopes each declared object key to `agentruns/<namespace>/<agentRun.name>/<agentRun.uid>/<key>`. Before
Pod exit, `agent-runner` uploads each declared regular file over the existing Pod-authenticated runner listener
(`AGENTS_STEERING_RUNNER_URL` on port `8091`) without exposing S3 credentials to the Pod or model subprocess. The
controller verifies the Pod -> Job -> AgentRun ownership chain and operator declaration, writes conditionally to the
namespace's `agents-artifacts` bucket with `If-None-Match: *`, performs an independent `GET` readback to confirm the
SHA-256 digest and byte length, and returns the verified receipt (`url`, `sha256`, `bytes`, `verifiedReadback: true`)
recorded in terminal runner status (`status.runner.artifacts.outputArtifacts` and `status.artifacts`). Runs that omit
keyed artifacts perform no upload; missing files, unauthorized targets, storage outages, or readback mismatches fail the
run closed before exit.

## Create An AgentRun With A Codex Goal

Use `spec.goal` when the run should carry a persistent Codex goal in addition to the task prompt. The prompt still comes
from `ImplementationSpec.spec.text` or `spec.implementation.inline.text`; the goal is separate runtime state used by
goal-aware Codex clients.

```yaml
apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  name: codex-goal-smoke-20260517
  namespace: agents
spec:
  agentRef:
    name: codex-agent
  implementation:
    inline:
      text: |
        Verify the goal-aware runner path without making source changes.
        Report whether the generated run payload includes the expected goal.
  goal:
    objective: Verify Codex goal support in the AgentRun runtime.
    tokenBudget: 8000
  ttlSecondsAfterFinished: 7200
  parameters:
    repository: proompteng/lab
    base: main
    head: codex/agentrun-goal-smoke-20260517
    stage: verification
  runtime:
    type: workflow
  secrets:
    - codex-openai-key
  workflow:
    steps:
      - name: verify
        parameters:
          stage: verify
        timeoutSeconds: 1800
  workload:
    resources:
      requests:
        cpu: 500m
        memory: 1024Mi
```

Rules:

- `spec.goal.objective` is required when `spec.goal` is present. It must be a non-empty string.
- `spec.goal.tokenBudget` is optional. If set, it must be a positive integer.
- To run with a goal and no token budget, omit `spec.goal.tokenBudget` entirely. Do not set it to `0`, `null`, or an
  empty string.
- Do not put the goal in `spec.parameters.prompt`; that field is rejected and would also override the task prompt model.
- Do not put persistent Codex goal fields in `spec.parameters`; the controller only reads goal data from
  top-level `spec.goal`.
- Runs that need Alpaca tools should add the allowed `alpaca-mcp` Secret to `spec.secrets`. That secret must contain
  `ALPACA_API_KEY` and `ALPACA_SECRET_KEY`; Codex provider images already include the `alpaca-mcp-server` binary and
  provider config.

### Goal Without A Token Budget

Use this form when the run needs persistent goal state, but should not have a fixed token budget.

```yaml
apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  name: codex-goal-no-budget-smoke-20260525
  namespace: agents
spec:
  agentRef:
    name: codex-agent
  implementation:
    inline:
      text: |
        Verify the goal-aware runner path without a token budget.
        Inspect the generated run payload and report the goal object.
  goal:
    objective: Verify Codex goal support without an explicit token budget.
  ttlSecondsAfterFinished: 7200
  parameters:
    repository: proompteng/lab
    base: main
    head: codex/agentrun-goal-no-budget-smoke-20260525
    stage: verification
  runtime:
    type: workflow
  secrets:
    - codex-openai-key
  workflow:
    steps:
      - name: verify
        parameters:
          stage: verify
        timeoutSeconds: 1800
  workload:
    resources:
      requests:
        cpu: 500m
        memory: 1024Mi
```

After apply, verify that the generated payload contains the objective and does not contain `tokenBudget`:

```bash
RUN=codex-goal-no-budget-smoke-20260525

CM=$(kubectl -n agents get cm -l agents.proompteng.ai/agent-run="$RUN" \
  -o jsonpath='{.items[0].metadata.name}')

kubectl -n agents get cm "$CM" -o jsonpath='{.data.run\.json}' | jq '.goal'
kubectl -n agents get cm "$CM" -o jsonpath='{.data.run\.json}' | jq '.goal | has("tokenBudget")'
```

Expected payload shape:

```json
{
  "objective": "Verify Codex goal support without an explicit token budget."
}
```

The `has("tokenBudget")` check should print `false`.

After apply, verify the controller materialized the goal into the generated run payload:

```bash
RUN=codex-goal-smoke-20260517

kubectl -n agents get agentrun "$RUN" -o yaml | rg -n 'goal:|objective:|tokenBudget:'

CM=$(kubectl -n agents get cm -l agents.proompteng.ai/agent-run="$RUN" \
  -o jsonpath='{.items[0].metadata.name}')

kubectl -n agents get cm "$CM" -o jsonpath='{.data.run\.json}' | jq '.goal'
kubectl -n agents get cm "$CM" -o jsonpath='{.data.agent-runner\.json}' | jq '.goal'
```

Expected payload shape:

```json
{
  "objective": "Verify Codex goal support in the AgentRun runtime.",
  "tokenBudget": 8000
}
```

## Preflight: Validate References Before `kubectl apply`

Run this check before creating an AgentRun:

```bash
RUN_NS=agents
AGENT_NAME=codex-agent
VCS_PROVIDER=github
SECRETS=(codex-github-token codex-openai-key)

kubectl -n "$RUN_NS" get agent "$AGENT_NAME"
kubectl -n "$RUN_NS" get versioncontrolprovider "$VCS_PROVIDER"

for s in "${SECRETS[@]}"; do
  kubectl -n "$RUN_NS" get secret "$s" >/dev/null || echo "missing secret: $s"
done
```

Rules:

- Every entry listed under `spec.secrets` must exist in the target namespace.
- If a secret is missing and not required for your current provider/runtime path, remove it from `spec.secrets`
  before apply.
- If a secret is required, create it first; otherwise pod startup will fail with `CreateContainerConfigError`.

Common failure signature:

```bash
kubectl -n agents describe pod <agent-run-pod> | rg -n 'CreateContainerConfigError|secret ".*" not found'
```

## Runner Image Selection (Avoid Accidental Overrides)

Image resolution order (highest first):

1. `AgentRun.spec.workload.image`
2. `AgentProvider.spec.workload.image`
3. `AGENTS_AGENT_RUNNER_IMAGE`
4. chart `runner.image.*`

Runner image entry points by interface:

- HTTP `/v1/agent-runs`: `spec.workload.image` (and workflow step `spec.workflow.steps[].workload.image`)
- gRPC `SubmitAgentRun`: `workload.image` (mapped into `AgentRun.spec.workload.image`)
- Native `OrchestrationRun` AgentRun steps: `step.workload.image` (mapped into submitted `AgentRun.spec.workload.image`)
- Controller fallback defaults: `AgentProvider.spec.workload.image`, `AGENTS_AGENT_RUNNER_IMAGE`, then the chart-managed
  runner image.

Chart default wiring for `AGENTS_AGENT_RUNNER_IMAGE` (highest first):

1. `env.vars.AGENTS_AGENT_RUNNER_IMAGE`
2. `runner.image.*`
3. chart default runner image

Safe default for normal runs:

- Do not set `spec.workload.image`; let the AgentProvider or controller-provided default image drive execution.

Use per-run image pinning only when:

- you are running a controlled canary/debug experiment, and
- you have verified the exact image is compatible with the configured agent provider/runtime.

## Runner Resource Selection

Resource resolution order for Job containers (lowest to highest precedence):

1. chart/controller defaults from `controller.defaultWorkload.resources` / `AGENTS_AGENT_RUNNER_RESOURCES`
2. `AgentProvider.spec.workload.resources`
3. `AgentRun.spec.runtime.config.resources`
4. `AgentRun.spec.workload.resources` or workflow step `workload.resources`

Use `spec.workload.resources` for normal per-run sizing. `spec.runtime.config.resources` is accepted for runtime-level
submissions and is overridden by explicit workload resources.

Shared Jobs request half a CPU and default to an eight-CPU limit. For a larger request, set
`spec.workload.resources.limits.cpu` to at least the requested amount. The controller rejects a request above the
effective limit before it creates a Job. It also uses the limit to size the OpenMP and OpenBLAS thread pools unless
the provider sets their thread counts.

Jobs using the standard runner image default to memory-backed scratch. Standard GitHub Lab Codex Jobs with an
8 GiB or larger `ephemeral-storage` request and 16 GiB or larger limit use disk for their generated `/workspace`
and writable Bun cache instead, regardless of node cache availability. `/tmp` and the controller-created Codex
home are still memory-backed. Use an explicit `spec.workload.volumes` mount for workspace data that must persist
across Jobs. See [workspace cache](workspace-cache.md) for verification.

## Verify The Run Is Using The Spec Text

After `kubectl apply`:

```bash
kubectl get agentrun -n agents leader-election-implementation-20260207-run -o yaml

# Inspect the generated run payload written by the controller
kubectl get cm -n agents -l agents.proompteng.ai/agent-run=leader-election-implementation-20260207-run -o name
kubectl get cm -n agents <run-spec-configmap> -o yaml | rg -n 'run.json:|\"prompt\"' -n
```

If `run.json.prompt` contains your ImplementationSpec `text`, you did not override the prompt.
If `spec.goal` is set, `run.json.goal.objective` should contain the goal text.

If `run.json.prompt` does not contain the expected ImplementationSpec text, fail the run setup and fix the spec.

## Verify System Prompt Is Actually Enforced

If the Agent relies on `defaults.systemPromptRef`, validate the runtime pod before trusting results:

```bash
RUN=leader-election-implementation-20260207-run
JOB=$(kubectl -n agents get jobs -l agents.proompteng.ai/agent-run="$RUN" -o jsonpath='{.items[0].metadata.name}')
POD=$(kubectl -n agents get pod -l job-name="$JOB" -o jsonpath='{.items[0].metadata.name}')

kubectl -n agents get pod "$POD" \
  -o jsonpath='{range .spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}' \
  | rg 'CODEX_SYSTEM_PROMPT_PATH|CODEX_SYSTEM_PROMPT_EXPECTED_HASH|CODEX_SYSTEM_PROMPT_REQUIRED'

kubectl -n agents exec "$POD" -- /bin/bash -lc \
  'test -f /workspace/.codex/system-prompt.txt && sha256sum /workspace/.codex/system-prompt.txt | awk "{print \$1}"'

kubectl -n agents get agentrun "$RUN" -o jsonpath='statusSystemPromptHash={.status.systemPromptHash}{"\n"}'
```

Required:

- `CODEX_SYSTEM_PROMPT_PATH` present and points to mounted prompt file.
- `CODEX_SYSTEM_PROMPT_REQUIRED=true`.
- `CODEX_SYSTEM_PROMPT_EXPECTED_HASH` matches mounted file hash and `status.systemPromptHash`.

## Parameter Wiring (Avoid Shell-Env Assumptions)

AgentRun parameters are recorded in generated payload files (`run.json.parameters` and `agent-runner.json.inputs`).
Do not assume parameters are exported as shell variables like `$confirm` or `$designDoc` inside the runner container.

If you need literal values in the user prompt:

- put them directly in `ImplementationSpec.spec.text`, or
- verify your rendering path by inspecting generated payloads after apply.

Treat `${key}` tokens in `ImplementationSpec.spec.text` as literal unless you have confirmed expansion in the generated
`run.json.prompt`.

## Monitor Execution

```bash
kubectl get agentrun -n agents leader-election-implementation-20260207-run
kubectl get job -n agents -l agents.proompteng.ai/agent-run=leader-election-implementation-20260207-run -o name
kubectl logs -n agents job/<job-name> -f

# If no logs are available yet, inspect pod startup errors:
kubectl -n agents get pod -l job-name=<job-name>
kubectl -n agents describe pod <pod-name>
```

## Durable Execution With Restate (Opt-In)

Standalone `runtime.type: job` runs can opt into provider-neutral Restate activation and a per-run resumable checkout
volume by setting `spec.runtime.config.execution: restate`:

```yaml
apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  name: durable-job-example
  namespace: agents
spec:
  agentRef:
    name: codex-agent
  implementation:
    inline:
      text: Implement the requested change and validate tests.
  runtime:
    type: job
    config:
      execution: restate
```

Contract and requirements:

- Supported value: only `spec.runtime.config.execution: restate` is accepted; any other non-null value is rejected by
  both the API and controller with no silent fallback.
- Incompatible combinations: `execution: restate` requires `runtime.type: job` and rejects `spec.workflow`, Swarm
  coordination runs, custom `spec.runtime.config.backoffLimit`, or user mounts/env colliding with `/workspace/lab` or
  `AGENTS_DURABLE_WORKSPACE`.
- Workspace isolation: the controller creates one `16Gi` `ReadWriteOncePod` `Filesystem` PVC on the cluster default
  dynamic CSI `StorageClass` per immutable `AgentRun` UID, owned by the `AgentRun` for garbage collection, pinned in
  `status.runtimeRef.workspaceUid`, and mounted at `/workspace/lab` using `subPath: checkout` only (never credentials).
- Activation and recovery: the controller dispatches to Restate (`AgentRunExecution/<uid>/run/send`) before creating the
  suspended Job (`spec.suspend: true`). Transient Restate outages or lost HTTP receipts keep the run `Pending` for safe
  requeue with the same `AgentRun` UID without stranding a suspended Job. The versioned `RestateDeployment` worker runs
  unprivileged (`automountServiceAccountToken: false`, no Kubernetes API credentials) and forwards Restate's Ed25519
  request identity JWT (`x-restate-jwt-v1`) to `agents-controllers` (`Service/agents-controllers-execution:8093`). The
  controller verifies the signed Restate JWT against `RESTATE_REQUEST_IDENTITY_KEYS` and releases the Job once via
  compare-and-swap only after verifying the `AgentRun` UID, spec hash, invocation ID, Job owner/UID label, and live
  workspace PVC identity. No prompts, provider responses, or credentials enter the Restate journal.
- Provider retry and side-effect limitations: the Job uses `backoffLimit: 1`, `podReplacementPolicy: Failed`, and
  `podFailurePolicy` so Kubernetes replaces a Pod once on `DisruptionTarget` eviction while failing immediately on any
  non-zero container exit. Provider invocations are **not** automatically retried after non-zero exits, and **external
  side effects (such as git pushes, API mutations, or external tool writes) are not guaranteed exactly-once** across
  evictions or restarts. Keep task-level external writes idempotent.

## Loop Workflow Examples

If you want one step to run multiple iterations while reusing the same workspace/state volume, start from:

- `charts/agents/examples/agentrun-workflow-loop-fixed.yaml`
- `charts/agents/examples/agentrun-workflow-loop-conditional.yaml`
- `docs/agents/agentrun-workflow-loop-launch-guide.md` (operational launch checklist, verification, troubleshooting)

Notes:

- Use `runtime.type: workflow`.
- Ensure loop state volumes are PVC-backed and reused across iterations.
- Conditional loops use CEL expressions under `workflow.steps[].loop.condition.expression`.

## `parameters.prompt` Policy

`spec.parameters.prompt` is not supported for AgentRuns. Define the task in `ImplementationSpec.spec.text` (or
`spec.implementation.inline.text` for inline runs).

## System Prompt Versus User Prompt

System prompt:

- Configures “how the agent behaves” (process, constraints, formatting, safety).
- Comes from Agent defaults only (`Agent.spec.defaults.systemPrompt` or `Agent.spec.defaults.systemPromptRef`).
- See `docs/agents/designs/custom-system-prompt-agent-runs.md`.

User prompt:

- Describes “what to do” for this run.
- Comes from `ImplementationSpec.spec.text` (or inline implementation text).

Do not use system prompt customization to compensate for an incorrect user prompt.

## Common Pitfalls Checklist

- You tried to use `spec.parameters.prompt` (this is rejected by validation).
- You used a multi-step workflow (`plan` + `implement`) for a design-doc run that should have been a single `implement` step.
- You referenced the wrong `ImplementationSpec` (check `spec.implementationSpecRef.name`).
- You assumed `${parameter}` placeholders were auto-expanded in prompt text without verifying `run.json.prompt`.
- You used a head branch that conflicts with another active run (see `docs/agents/version-control-provider-design.md`).
- Your `AgentRun.metadata.name` exceeded 63 chars and failed when propagated into Kubernetes label values.
- You set `spec.workload.image` to a stale/incompatible image instead of inheriting controller defaults.
- Required secrets were not allowlisted or not included in `spec.secrets`.
- A secret referenced in `spec.secrets` does not exist in the run namespace (`CreateContainerConfigError`).
- The repo is not in the allowlist configured for the controllers deployment.
- You expected “followers not-ready” behavior without having implemented leader election in code and chart.

## Submitting through Relay

Tengri and standalone OpenCode can submit to an approved Agents target through the existing Relay connector.
Use `start_run` with task text; namespace, agent, repository, credential bindings and runtime deadline are set by
the target profile. The returned `runId` is also the Relay operation ID. If a reply is lost, call `get_run` with
that same ID; never start another run to recover it. `read_logs`, `get_result` and `cancel_run` use that ID.
See [Relay's connector contract](../../services/relay/README.md#agentrun-connector) for policies and rollout.
