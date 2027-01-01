# Agents Helm Chart

Agents installs a Kubernetes-native control plane for running agent and automation work as normal Kubernetes resources.

If you already understand Deployments and Jobs, this is the shortest mental model:

- You create an `AgentRun` custom resource when you want work done.
- Agents controllers watch that resource and launch Kubernetes Jobs/Pods to do the work.
- The run status is written back to the `AgentRun`, so Kubernetes stays the source of truth.

The chart is published on Artifact Hub:

- Artifact Hub: <https://artifacthub.io/packages/helm/agents/agents>
- OCI chart: `oci://ghcr.io/proompteng/charts/agents`
- [Current chart version](Chart.yaml)

## Agents Shell

Configure one Git checkout per deployment. This example uses a pre-mounted checkout at
`/workspace/src/product` with a matching fetch and push origin.

```yaml
agentsShell:
  enabled: true
  workspace:
    existingClaim: product-workspace
    repository: example/product
    origin: https://git.example.org/example/product.git
    checkoutPath: /workspace/src/product
    baseBranch: trunk
  env:
    vars:
      AGENTS_SHELL_RESOURCE: https://shell.example.org/mcp
      AGENTS_SHELL_OAUTH_ISSUER: https://id.example.org
      AGENTS_SHELL_ALLOWED_SUBJECTS: example-operator
```

Agent Shell requires a persistent volume claim. Set `workspace.existingClaim` to mount a prepared checkout.
For a new workspace, omit `existingClaim` and enable `workspace.bootstrap.enabled` to clone into a chart-managed claim.
Set `workspace.storageClassName` and `workspace.size` for that claim.
Use `workspace.root` to move the volume mount. Keep `checkoutPath` inside that root and outside
the reserved `worktrees` and `.agents-shell` directories. Set both `AGENTS_SHELL_GIT_USER_NAME`
and `AGENTS_SHELL_GIT_USER_EMAIL` for Git commits.

The default shell has no optional integrations, Kubernetes role bindings or mounted service account token.
Enable tool groups with `AGENTS_SHELL_INTEGRATIONS` and supply their required configuration.
Available groups are `memory`, `kubernetes` (including target probes), `infrastructure`, `bmc`,
`paperless`, `agent-runs`, `diagnostics` (trajectory inspection) and `ontology`. Separate names with commas.
Paperless requires `AGENTS_SHELL_PAPERLESS_URL` and an absolute `AGENTS_SHELL_PAPERLESS_TOKEN_FILE`.
Its file transfer operations require Linux with procfs. The server reads the token on each request.

Before upgrading to 0.15, remove `workspace.volumeMode` and `workspace.enabled` from older values.
Before replacing a pod that uses `emptyDir`, copy and verify its entire workspace on the new claim.
Keep the same absolute paths for linked worktrees.
If you are upgrading from before 0.14, save changes and close sessions first. Startup rejects records
that omit the checkout, origin or repository.

For Kubernetes access, configure `agentsShell.serviceAccount.automountServiceAccountToken` and
the appropriate role bindings explicitly. Anyone with shell execution can use the credentials mounted in the pod.

### Agents Shell permissions

The server accepts the OAuth scopes `agents-shell.read`, `agents-shell.write` and `agents-shell.admin`.
Write includes read. Admin includes both and keeps the complete enabled catalog. An absent or unrelated scope grants no tools.
The same requirements apply to discovery and direct calls. Sessions and jobs still require ownership.

| Minimum role | Operations |
| --- | --- |
| Read | `agent_guide`, `runtime_doctor`, `repo_session_status`, `read_file`, `search`, `git`, `read`, `status` |
| Read | `retrieve_context`, `memory_get`, `memory_list`, `memory_reflect`, `inspect_trajectories`, `auto_ontology` |
| Read | `paperless_status`, `paperless_search`, `paperless_get_document`, `paperless_list_metadata`, `paperless_get_task` |
| Read | `infrastructure`, `bmc`, `get_agent_run`, `get_agent_run_logs`, `inspect_agent_run` |
| Write | `repo_session_open`, `repo_session_close`, `apply_patch`, `memory_save`, `memory_retire`, `memory_page` |
| Write | `paperless_upload`, `paperless_download`, `paperless_create_metadata`, `paperless_update_document`, `paperless_ai_suggestions` |
| Admin | `exec`, `cancel`, `git_write`, `kubectl`, `kubectl_admin`, `target_probe`, `create_agent_run`, `cancel_agent_run`, `steer_agent_run` |

Each verified workload in `MCP_DEPLOYMENT_BINDINGS` must have exactly one entry in
`AGENTS_SHELL_DEPLOYMENT_ROLES`, for example `{"system:serviceaccount:research:worker":"read"}`.
An unmatched role or missing assignment stops startup. Workload roles do not replace OAuth scopes for users.

Grant read only to callers trusted with all enabled data, including documents and job logs.
Write can force-close its own sessions and modify shared documents or memory. Git helpers, unrestricted
commands, privileged cluster clients and delegated jobs require admin. The inspection wrapper also
uses the pod's Kubernetes identity. This is tool authorization within a trusted deployment. Use separate
deployments, credentials and storage for different trust boundaries.

## AgentRun memory

Enable `memoryMcpGateway.enabled` with matching controller and runner images to project memory into Job-backed runs in
`memoryMcpGateway.namespaces`. The scope defaults to the controller's namespaces. The gateway needs an existing memory
database and embedding configuration and gets read-only roles in its configured namespaces. The chart isolates runner
egress to the memory gateway and DNS unless you add
`memoryMcpGateway.runnerEgress` rules for your model and other approved services. Remove overlapping allow-all policies
for AgentRun Pods, because NetworkPolicies are additive. See the [compounding memory runbook](../../docs/agents/compounding-memory.md).

To enable experiment registration, set `memoryMcpGateway.researchWriterSecretRef.name` and `.key` to the approved
writer Secret in the gateway namespace (`fqdn-uri` for the DSN plus public `ca.crt`). The chart sends the URL and
projects only `ca.crt` read-only onto `/var/run/secrets/bayn-research-writer/ca.crt` (with
`BAYN_RESEARCH_WRITER_SSLROOTCERT`) on the gateway container only, preserving separate per-pool TLS trust, and adds the
writer Secret to the controller's blocked-secret admission list. Leave the setting unset until the writer login,
function grant, sealed gateway Secret, and gateway-only primary database egress are in place.

## AgentRun concurrency

Set `controller.concurrency.uncappedAgents` to exempt exact `namespace/agent-name` pairs from active AgentRun ceilings.
Their active runs sit outside the shared namespace, cluster, and repository counts. Submission rate and queue limits still apply,
and Kubernetes and model provider capacity determine how many jobs can run.

## Start Here

Use the local end-to-end path first. It builds Agents images from this repository, creates a kind cluster, installs Postgres, deploys the chart, submits a smoke `AgentRun`, and waits for that run to succeed.

```bash
git clone https://github.com/proompteng/lab.git
cd lab

scripts/agents/kind-e2e.sh
```

Expected final output:

```text
Agents chart kind run complete.
```

Verify the result yourself:

```bash
kubectl --context kind-agents -n agents get deploy,pods,svc
kubectl --context kind-agents -n agents get agentrun agents-workflow-smoke -o jsonpath='{.status.phase}{"\n"}'
kubectl --context kind-agents -n agents describe agentrun agents-workflow-smoke
kubectl --context kind-agents -n agents get jobs
```

Clean up the local cluster:

```bash
kind delete cluster --name agents
```

### What The Script Does

`scripts/agents/kind-e2e.sh` is intentionally more useful than a render-only demo:

1. Creates or reuses a kind cluster named `agents`.
2. Builds the Agents container images for the control plane, controllers, and Codex runner.
3. Loads that image into kind.
4. Installs a disposable `pgvector/pgvector` Postgres deployment and creates the required `vector` and `pgcrypto` extensions.
5. Creates the database URL Secret the chart expects.
6. Installs this chart with `charts/agents/values-kind.yaml`, which grants CRD discovery RBAC and uses `/health`
   as the local readiness gate.
7. Applies the smoke `AgentProvider`, `Agent`, `ImplementationSpec`, and `AgentRun`.
8. Waits for `agentrun/agents-workflow-smoke` to report `Succeeded`.

The important point: this proves the chart can do real controller work, not just pass `helm template`.

## Install The Published Chart

Use this path when you already have:

- Kubernetes `1.25+`
- Helm with OCI registry support
- A Postgres-compatible database URL
- An Agents control-plane image your cluster can pull
- An Agents Codex runner image your cluster can pull for `AgentRun` Jobs

The chart package is public. The runtime images are an operator decision: the local quickstart builds an image for kind, while production should use your promoted image tags and digests.

Create the namespace and database Secret:

```bash
kubectl create namespace agents

kubectl -n agents create secret generic agents-db-app \
  --from-literal=url='postgresql://USER:PASSWORD@HOST:5432/agents?sslmode=require'
```

Create a values file for your environment:

```yaml
# agents-values.yaml
image:
  repository: registry.example.com/platform/agents-control-plane
  tag: 2026-05-05
  digest: sha256:REPLACE_WITH_AGENTS_CONTROL_PLANE_IMAGE_DIGEST
  pullSecrets:
    - registry-cred

runner:
  image:
    repository: registry.example.com/platform/agents-codex-runner
    tag: 2026-05-05
    digest: sha256:REPLACE_WITH_RUNNER_IMAGE_DIGEST
    pullSecrets:
      - registry-cred

imagePolicy:
  requireDigest: true

database:
  secretRef:
    name: agents-db-app
    key: url

controller:
  namespaces:
    - agents

controllers:
  enabled: true

orchestrationController:
  enabled: true

supportingController:
  enabled: true

rbac:
  clusterScoped: true

readinessProbe:
  # Use /health for first install. /ready also checks production dependencies such
  # as execution trust and memory embeddings; enable it after those are configured.
  path: /health
```

Install:

```bash
helm upgrade --install agents oci://ghcr.io/proompteng/charts/agents \
  --version 0.11.1 \
  --namespace agents \
  --values agents-values.yaml \
  --wait
```

Check the control plane:

```bash
kubectl -n agents rollout status deployment/agents --timeout=180s
kubectl -n agents get deploy,svc,pods

kubectl -n agents port-forward svc/agents 8080:80
curl -sf http://127.0.0.1:8080/health
curl -sf http://127.0.0.1:8080/ready
```

The same HTTP Service exposes the TanStack Start control-plane UI at `/`, existing `/v1/*` APIs, and the `/mcp`
endpoint. If you expose `svc/agents` through an ingress or Tailscale Service, route all three surfaces to the
same HTTP port.

Run the chart smoke examples from the published package:

```bash
helm pull oci://ghcr.io/proompteng/charts/agents --version 0.11.1 --untar

kubectl -n agents apply -f agents/examples/agentprovider-smoke.yaml
kubectl -n agents apply -f agents/examples/agent-smoke.yaml
kubectl -n agents apply -f agents/examples/implementationspec-smoke.yaml
kubectl -n agents apply -f agents/examples/agentrun-workflow-smoke.yaml

kubectl -n agents wait --for=condition=Succeeded agentrun/agents-workflow-smoke --timeout=300s
kubectl -n agents describe agentrun agents-workflow-smoke
```

## First Concepts

You do not need to understand every CRD before installing the chart. These are the pieces that matter first:

| Concept                | What it means                                                                       | First example                                 |
| ---------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------- |
| Agents control plane   | The control plane installed by this chart. It watches CRDs and coordinates work.    | `Deployment/agents`                           |
| AgentRun               | One requested unit of work. This is what you create when you want something to run. | `examples/agentrun-workflow-smoke.yaml`       |
| Agent                  | A reusable worker profile. It points at an AgentProvider and can define defaults.   | `examples/agent-smoke.yaml`                   |
| AgentProvider          | How an agent is executed, such as a command, adapter, or runner entrypoint.         | `examples/agentprovider-smoke.yaml`           |
| ImplementationSpec     | The task text and required inputs for a run.                                        | `examples/implementationspec-smoke.yaml`      |
| Runner image           | The image used by Jobs/Pods launched for an AgentRun.                               | `runner.image.*`                              |
| Memory                 | Optional storage configuration for agents that need persistent context.             | `examples/memory-sample.yaml`                 |
| VersionControlProvider | Optional repo access configuration for runs that clone, commit, push, or open PRs.  | `examples/versioncontrolprovider-github.yaml` |

## What Gets Installed

The chart installs:

- Agents control-plane `Deployment` and HTTP `Service`
- TanStack Start control-plane UI served by the same HTTP `Service` as `/v1/*` and `/mcp`
- Optional gRPC `Service`
- Optional controllers deployment for reconciliation/runtime work
- Optional metrics `Service`, `ServiceMonitor`, and Grafana dashboard ConfigMap
- RBAC for the selected namespace or cluster scope
- CRDs for agents, runs, providers, implementation specs, memory, version control providers, orchestration, tools, signals, schedules, artifacts, workspaces, approvals, budgets, and secret bindings

The chart does **not** install:

- A production database
- An ingress or public load balancer
- A global cluster-wide controller unless you ask for it
- Production secrets
- Your private runner image

That is deliberate. The chart should be safe to install into a namespace and then expand from there.

## Common Tasks

### Render Before Installing

```bash
helm template agents oci://ghcr.io/proompteng/charts/agents \
  --version 0.11.1 \
  --namespace agents \
  --values agents-values.yaml
```

### Run Helm Test

The chart includes an opt-in test Pod that curls the in-cluster health endpoint through the rendered Service.

```bash
helm upgrade --install agents oci://ghcr.io/proompteng/charts/agents \
  --version 0.11.1 \
  --namespace agents \
  --values agents-values.yaml \
  --set tests.enabled=true \
  --wait

helm test agents --namespace agents
```

### Repository CI

The `Agents Kind smoke` job runs on a GitHub-hosted Ubuntu runner. The official Tailscale action joins an ephemeral
`tag:ci` node before Kind pulls published Agents images from `registry.ide-newton.ts.net`. Changed runtime images are
built with Nix using `https://attic.ide-newton.ts.net/lab` and loaded into Kind. The test uses its own cluster and does
not connect to the production Kubernetes API.

Configure repository secrets `TS_OAUTH_CLIENT_ID` and `TS_OAUTH_SECRET` with a Tailscale OAuth client that can write
auth keys for `tag:ci`. The tailnet policy must permit that tag to reach the registry and Attic on TCP 443. The job
checks registry connectivity from both the host and the Kind node, configures the node to use MagicDNS, and verifies
Attic when local image builds need it. The Tailscale node logs out when the job ends.

### Use A Local Chart Checkout

```bash
helm lint charts/agents
helm template agents charts/agents --namespace agents --values charts/agents/values-kind.yaml
helm upgrade --install agents charts/agents --namespace agents --values charts/agents/values-kind.yaml --wait
```

For a full local run with a real cluster and smoke `AgentRun`, use `scripts/agents/kind-e2e.sh` instead of these render/install-only commands.

## Production Configuration

### Images

Production should pin image tags and digests:

```yaml
image:
  repository: registry.example.com/platform/agents-control-plane
  tag: 2026-05-05
  digest: sha256:...
  pullSecrets:
    - registry-cred

runner:
  image:
    repository: registry.example.com/platform/agent-runner
    tag: 2026-05-05
    digest: sha256:...
    pullSecrets:
      - registry-cred

imagePolicy:
  requireDigest: true
```

`imagePolicy.requireDigest=true` rejects mutable chart-managed images at render time. It covers the control plane,
runner image defaults, Argo CD hooks, Helm tests, and non-canonical runtime image env aliases.

### Database

Use an existing Secret for production:

```yaml
database:
  secretRef:
    name: agents-db-app
    key: url
  caSecret:
    name: agents-db-ca
    key: ca.crt
```

Use `database.createSecret.enabled=true` only when you intentionally want Helm to own the database URL Secret.

### Controller Scope

Start with one watched namespace and cluster-scoped RBAC:

```yaml
controller:
  namespaces:
    - agents
rbac:
  clusterScoped: true
```

The controller needs cluster-scoped read access to CustomResourceDefinitions so `/ready` can distinguish missing
CRDs from missing RBAC. Use namespace-scoped RBAC only when you intentionally keep the readiness probe on `/health`
or provide that CRD read permission outside this chart.

Watch multiple namespaces by listing them:

```yaml
controller:
  namespaces:
    - team-a
    - team-b
rbac:
  clusterScoped: true
```

Valid scope patterns:

| Mode                                     | Namespace list          | `rbac.clusterScoped` |
| ---------------------------------------- | ----------------------- | -------------------- |
| First install / production readiness     | omitted or `["agents"]` | `true`               |
| Namespace Role only, `/health` readiness | omitted or `["agents"]` | `false`              |
| Multiple namespaces                      | `["team-a", "team-b"]`  | `true`               |
| All namespaces                           | `["*"]`                 | `true`               |

Invalid combinations fail at render time, including empty scope lists, wildcard mixed with real namespace names, and multi-namespace scope with namespaced RBAC.

Kubernetes watches recycle after 300 seconds by default. Set `env.vars.AGENTS_KUBE_WATCH_TIMEOUT_SECONDS` to tune
this for both deployments. The minimum accepted value is 30 seconds and values above 600 are capped at 600;
missing, invalid, or too-small values use the default. Normal closes resume from the last observed resource version
without contributing to watch health degradation.

### Runner Defaults

The controller resolves AgentRun Job images from per-run, provider, and chart defaults.

Precedence:

1. `AgentRun.spec.workload.image`
2. `AgentProvider.spec.workload.image`
3. `env.vars.AGENTS_AGENT_RUNNER_IMAGE`
4. `runner.image.*`

Use `env.vars.AGENTS_AGENT_RUNNER_IMAGE` for an explicit runner image override.

The standard runner's generated scratch volumes have per-mount ceilings: 16 GiB for `/workspace`, 6 GiB for `/tmp`,
8 GiB for `/opt/bun/install/cache`, 4 GiB for the AGY `/root/.gemini` home when mounted, and 1 GiB for the Codex auth
home when mounted. They normally use tmpfs and are capped at the Job's configured memory limit when smaller. Standard
GitHub Lab Codex Jobs with at least an 8 GiB
`ephemeral-storage` request and 16 GiB limit use disk for their generated workspace and Bun cache; the Pod's
ephemeral-storage limit applies to these two volumes and other local storage together. Use
`controller.defaultWorkload.affinity` and
`controller.defaultWorkload.topologySpreadConstraints` to set default scheduling for AgentRun Jobs.

### Availability

Enable disruption protection and controller rollout safety:

```yaml
podDisruptionBudget:
  enabled: true
  maxUnavailable: 1

controllers:
  enabled: true
  podDisruptionBudget:
    enabled: true
    maxUnavailable: 1
  deploymentStrategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
```

When the Auto Ontology MCP gateway is enabled, use `autoOntologyMcpGateway.podDisruptionBudget`,
`autoOntologyMcpGateway.tolerations`, and `autoOntologyMcpGateway.topologySpreadConstraints` to manage its
availability and scheduling separately. For each disruption budget, set `maxUnavailable` to use it instead
of `minAvailable`.

### Observability

Metrics are enabled by default. Add ServiceMonitor and dashboard support when your cluster has Prometheus Operator and a Grafana sidecar:

```yaml
metrics:
  enabled: true
  service:
    enabled: true
  serviceMonitor:
    enabled: true
    labels:
      release: kube-prometheus-stack
  dashboards:
    enabled: true
```

The ServiceMonitor scrapes the control-plane metrics Service. With `controllers.enabled: true`, it also scrapes a
separate controller-only ClusterIP Service so the dashboard receives controller metrics such as queue snapshots.

Set `telemetry.otlpEndpoint` to export controller lifecycle spans over OTLP/HTTP. Set
`telemetry.runnerTracingEnabled: true` to pass that endpoint to standard Codex Job runners as well.
Allow egress from those Job pods only to the chosen trace receiver. The runner batches tool and turn spans
and continues even if the receiver is unavailable.

### Network Policy

The chart can create a NetworkPolicy, but you must set rules that match your cluster. Start restrictive and explicitly allow Postgres, Kubernetes API, registry, and any external APIs your runners need.

```yaml
networkPolicy:
  enabled: true
  policyTypes:
    - Ingress
    - Egress
  ingress: []
  egress: []
```

### Rollouts On External Secret Changes

Helm cannot safely read live Secret or ConfigMap payloads during template rendering. If a pod depends on externally managed Secret/ConfigMap data and you want deterministic rollouts, enable explicit checksums:

```yaml
rolloutChecksums:
  enabled: true
  secrets:
    - name: agents-db-app
      namespace: agents
      checksum: d34db33fd34db33fd34db33fd34db33fd34db33fd34db33fd34db33fd34db33f
```

Generate a stable Secret payload hash:

```bash
kubectl -n agents get secret agents-db-app -o json |
  jq -cS '{data: .data, binaryData: .binaryData}' |
  sha256sum | awk '{print $1}'
```

## AgentRun Examples

### Minimal Smoke Workflow

This is the example used by the end-to-end kind script:

```bash
kubectl -n agents apply -f charts/agents/examples/agentprovider-smoke.yaml
kubectl -n agents apply -f charts/agents/examples/agent-smoke.yaml
kubectl -n agents apply -f charts/agents/examples/implementationspec-smoke.yaml
kubectl -n agents apply -f charts/agents/examples/agentrun-workflow-smoke.yaml
kubectl -n agents wait --for=condition=Succeeded agentrun/agents-workflow-smoke --timeout=300s
```

### Version Control Runs

Runs that clone, commit, push, or open pull requests need a `VersionControlProvider`:

```bash
kubectl -n agents apply -f charts/agents/examples/versioncontrolprovider-github.yaml
```

A GitHub App example is available at `charts/agents/examples/versioncontrolprovider-github-app.yaml`.

Token guidance:

- Prefer GitHub App installation tokens for production.
- Fine-grained PATs need repository contents and pull request scopes for write flows.
- Deny rules win over allow rules in repository policy.
- Runs with `spec.vcsPolicy.mode` other than `none` are blocked if the repository is not allowed.

### agentctl

`agentctl` can submit runs through Kubernetes or gRPC. The chart exposes gRPC with:

```yaml
grpc:
  enabled: true
  servicePort: 50051
```

Example run submission:

```bash
agentctl run submit \
  --agent smoke-agent \
  --impl smoke-impl \
  --runtime workflow \
  --workload-image busybox:1.36
```

## Troubleshooting

### Pod Is `ImagePullBackOff`

The cluster cannot pull `image.*` or `runner.image.*`.

```bash
kubectl -n agents describe pod -l app.kubernetes.io/instance=agents
kubectl -n agents get events --sort-by=.lastTimestamp | tail -40
```

Fix the image repository/tag/digest or add the pull secret name under `image.pullSecrets` and `runner.image.pullSecrets`.

### Deployment Is `CrashLoopBackOff`

Check database connectivity and migrations first:

```bash
kubectl -n agents logs deploy/agents --tail=200
kubectl -n agents get secret agents-db-app -o jsonpath='{.data.url}' | base64 -d
```

Common causes:

- Database host is not reachable from inside the cluster.
- Database credentials are wrong.
- TLS mode or CA Secret does not match the database.
- Migrations are disabled before schema exists.

### AgentRun Does Not Finish

```bash
kubectl -n agents describe agentrun agents-workflow-smoke
kubectl -n agents get jobs,pods
kubectl -n agents logs job/<job-name>
kubectl -n agents logs deploy/agents-controllers --tail=200
```

Common causes:

- `controllers.enabled=false` in an install that expects controller-launched Jobs.
- Runner image cannot be pulled.
- RBAC scope does not include the namespace where the AgentRun lives.
- Admission policy rejected the run.

### Helm Render Fails

The chart validates unsafe or ambiguous values at render time. Read the error message first, then check:

```bash
helm template agents charts/agents --namespace agents --values agents-values.yaml --debug
```

Frequent render failures:

- `imagePolicy.requireDigest=true` without image digests.
- Empty namespace scope arrays.
- Multi-namespace scope without cluster-scoped RBAC.
- Managed gRPC env vars overridden with conflicting values.
- `rolloutChecksums.enabled=true` without checksums for referenced external Secrets/ConfigMaps.

## Reference

### High-Value Values

| Value                                                                | Purpose                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `image.repository`, `image.tag`, `image.digest`                      | Default Agents image used by the control-plane and controllers.           |
| `controlPlane.image.*`, `controllers.image.*`                        | Optional per-deployment overrides when those images differ.               |
| `runner.image.repository`, `runner.image.tag`, `runner.image.digest` | Global fallback image for AgentRun Jobs.                                  |
| `imagePolicy.requireDigest`                                          | Require immutable image digests for chart-managed images.                 |
| `database.secretRef.*`                                               | Existing database URL Secret.                                             |
| `database.caSecret.*`                                                | Optional Postgres CA certificate Secret.                                  |
| `controller.namespaces`                                              | Namespaces the main controller watches.                                   |
| `orchestrationController.namespaces`                                 | Namespaces the orchestration controller watches.                          |
| `supportingController.namespaces`                                    | Namespaces supporting controllers watch.                                  |
| `rbac.clusterScoped`                                                 | Use ClusterRole/ClusterRoleBinding instead of namespace Role/RoleBinding. |
| `controllers.enabled`                                                | Run the controller deployment.                                            |
| `grpc.enabled`                                                       | Expose gRPC support for in-cluster clients and agentctl.                  |
| `metrics.serviceMonitor.enabled`                                     | Create a ServiceMonitor.                                                  |
| `telemetry.otlpEndpoint`                                             | Opt-in OTLP/HTTP base URL for AgentRun lifecycle traces.                  |
| `podDisruptionBudget.enabled`                                        | Create a PDB for the control plane.                                       |
| `controllers.podDisruptionBudget.enabled`                            | Create a PDB for controllers.                                             |
| `tests.enabled`                                                      | Render the optional Helm test Pod.                                        |

See `values.yaml` and `values.schema.json` for the full contract.

### Publishing The Chart

Pull requests that change templates, CRDs, or `values.yaml` must increase `Chart.yaml`'s version. Keep the same
version in `artifacthub-pkg.yml`.

Package and validate locally:

```bash
bun packages/scripts/src/agents/publish-chart.ts --dry-run
```

Publish to GHCR:

```bash
bun packages/scripts/src/agents/publish-chart.ts
```

The repository workflow also pushes Artifact Hub OCI metadata and waits until Artifact Hub reports the published version as latest.

Signed publishing uses Helm provenance files. Set:

- `AGENTS_CHART_SIGN=true`
- `AGENTS_CHART_SIGN_KEY`
- `AGENTS_CHART_SIGN_KEYRING` if needed
- `AGENTS_CHART_SIGN_PASSPHRASE_FILE` if needed

## Support

Open an issue with:

- Chart version
- Kubernetes version
- Helm version
- Values file with secrets removed
- `helm template ... --debug` output for render issues
- Relevant `kubectl describe`, `kubectl logs`, and `kubectl get events` output for runtime issues

## Swarm coordination

[Google Antigravity's Swarm documentation](https://antigravity.google/docs/swarm/) describes the coordination model:
named members share a board and wait for direct mentions. Agents uses the same model across providers without relying
on Google to run Galactic's workers.

Enable `swarm.enabled` and `swarm.coordination.enabled` once the matching Agents control-plane, controller, and runner
images are available. Enable the matching Anypi image for native Pi tools. The chart leaves coordination off in all
profiles so a chart-only update does not start the gateway before its image is promoted. Existing cadence-based Swarms
are unchanged. Use the [example](examples/swarm-sample.yaml) to create a coordinating Swarm. It needs a reachable
Agents Postgres database, a PVC provisioner, and the referenced Agents, providers, and VCS provider in its namespace.

- The controller creates Job-backed AgentRuns only for profiles explicitly listed under `spec.coordination.providers`.
  Give these Agents equivalent trust. A worker can delegate to any listed profile and share data on the board.
  Configure `models` on a profile to authorize overrides. Otherwise the current AgentProvider default is used.
- The dedicated ClusterIP gateway accepts pod-bound `agents.proompteng.ai/swarm` tokens. It checks the Pod, Job,
  AgentRun, and Swarm UIDs against the current member assignment. No runner RBAC grant is required. Its NetworkPolicy
  allows only Swarm Job pods in the controller namespaces. Set `swarm.coordination.runnerEgress=true` to add the gateway
  to the allowlist for runners **already isolated for egress**, alongside their existing DNS, model, and Git rules.
- Codex, Antigravity, and Anypi receive `swarm`, `post_message`, `read_board`, and `swarm_wait` automatically.
  Custom exec providers receive the same token, URL, workspace, and model environment contract. They can use the HTTP
  MCP endpoint directly or launch `bun "$AGENTS_SWARM_MCP_BRIDGE"` for stdio. The bridge rereads the token each request.
  Send `X-Agent-Run-Name`, `X-Agent-Run-UID`, and `X-Swarm-UID` with direct requests.
- Use `/v1/swarms/<name>/board` for reads or posts, `/members` for roster actions, `/wait` for long polling, and
  `/mcp` for MCP. Set `?namespace=<namespace>` on each request. Urgent posts and monitor nudges also need the
  existing `AGENTS_STEERING_RUNNER_URL` setup for live delivery.
- Board sequences are decimal int64 strings. Reads return a recent page, the oldest page strictly after a cursor, exact
  `seqs`, or a roster snapshot. Pass the last sequence actually read to `swarm_wait`. Postgres wakes the request on
  commit; there are no idle model requests. A bounded HTTP wait is renewed inside the bridge, not by the model.
  The Pod and its scheduler slot remain allocated while parked. A stopped worker starts a new run when addressed.
- `inherit` reads the coordinator's configured base ref with read-only VCS permissions. `share` and `branch` give
  each author a distinct checkout and branch, `codex/swarm-<swarm>-<member>`. Use distinct Swarm names when coordinating
  work against the same repository. The standard runner can use its existing Git cache for `inherit` and `share`;
  `branch` clones independently. Every member keeps its checkout on a separate PVC so restarts don't discard unlanded
  work. A fork starts from the source's **published** branch and references the source's public brief and last post.
  A fork does not copy a sibling's local writes, credentials, or private transcript.
- A model switch drains the old AgentRun before scheduling its replacement against the same workspace. Same-provider
  runners can resume persisted sessions; different providers use the board and checkout rather than interpreting a
  foreign transcript. Killing a worker retains its PVC and branch. An operator can explicitly delete the PVC with
  `agentctl swarm kill --cleanup-workspace`; the controller never deletes remote Git branches. Deleting a Swarm does
  not delete its PVCs. Delete unused claims after reviewing or landing their work.
- Spec-level monitor settings override the chart defaults. A diagnostic targets one member. Post a `handoff` to mark
  your assignment resolved and include evidence and branch or commit details. The final handoff instructs the
  coordinator to check Auto Ontology for relevant domain context and persist a distilled note through an authorized
  `memory_save` tool. Without that tool, leave the distilled finding on the durable board for an operator to save.
