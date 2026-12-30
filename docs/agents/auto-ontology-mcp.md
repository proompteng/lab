# Auto Ontology MCP for AgentRuns

The Agents gateway exposes read-only catalog and observability tools over Streamable HTTP. Codex and AGY Ultra
(`agy-ultra`) use `/usr/local/bin/auto-ontology-mcp-bridge` over stdio. AnyPi discovers the 12 catalog tools directly
through MCP and registers the tools in Pi with the `auto_ontology_` prefix. Each runner sends a rotating projected
Kubernetes token. The gateway checks the token's audience, provider-specific service account, Pod/Job/AgentRun
ownership, and active phase. The runner never receives the Auto Ontology API key.

## API boundary

The gateway sends `x-api-key` to `http://frontend.auto-ontology.svc.cluster.local:3000`; no browser
OAuth is needed. Use the frontend even inside the cluster: in the pinned 1.3.0 release it serves
`/api/acronyms` itself and authenticates requests that it forwards to FastAPI. The private backend
on port 3001 trusts identity from the frontend and is not an API-key authorization boundary. Do not
point the gateway at it. The separate [NVIDIA MCP service](../../argocd/applications/auto-ontology/README.md)
on port 3003 has its own sign-in flow.

The gateway exposes `check_readiness`, `search_terms`, `get_term`, `get_term_columns`,
`get_term_sql_attributes`, `get_sql_attribute`, `describe_table`, `list_acronyms`, `list_rules`,
`list_custom_analyses`, `check_answerable`, and `ask_question`. It has no generic HTTP or SQL tool.
Use `check_readiness` to check compilation and catalog ingestion (not database connectivity).
For an exact glossary definition, pass only `term_id` from `search_terms` to either question tool.
This path reads one authenticated catalog record and runs no model, embeddings, or SQL. It reports
whether a definition exists, not whether a data query is possible. Use `question` for natural-language
data questions and `check_answerable` when semantic coverage is uncertain. The chat POST omits all conversation fields, so it
does not persist a conversation or run the chart step. Source database credentials must be read-only:
the upstream service, not this gateway, executes generated SQL. Chat returns at most 100 rows.
Large responses fail explicitly instead of returning partial data.

## Galactic observability

Codex and AGY Ultra (`agy-ultra`) AgentRuns with the existing triage identities can investigate any Galactic workload
with observable signals. Discover the following tools under the same `auto_ontology` MCP server.
`get_trace` reports observed service dependencies when a child span and its parent belong to different services.
The links describe the spans present in that trace and include Kubernetes namespaces when available.

| Tool                                                | Evidence                                                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `discover_telemetry`                                | Mimir and Loki labels and their values, or Tempo TraceQL attributes and their values                                                                                     |
| `query_metrics`                                     | Mimir PromQL instant or range queries                                                                                                                                    |
| `query_logs`                                        | Loki LogQL range queries                                                                                                                                                 |
| `search_traces`, `get_trace`, `query_trace_metrics` | Tempo TraceQL search, trace-by-ID lookup, and span-derived metrics                                                                                                       |
| `inspect_alerting`                                  | Alertmanager alerts, groups and silences, or evaluated Mimir rules                                                                                                       |
| `find_dashboards`                                   | Grafana dashboard discovery and exact definitions                                                                                                                        |
| `get_cluster_evidence`                              | Paginated workload, routing, delivery, streaming, storage, workflow and certificate metadata through the runner's existing Kubernetes identity                           |
| `inspect_workload`                                  | Exact workload, controller UID chain, Pod image IDs, Service endpoints, PVC bindings, and matching Argo and current Kargo receipts                                       |
| `list_temporal_executions`                          | Paginated Temporal Visibility execution status, identities and task queues                                                                                               |
| `get_flink_job_evidence`                            | Active operator job, vertex record counts, checkpoints and optional Kafka partition offsets for `torghut-ta` and `market-data-archive`                                   |
| `fleet_signal_coverage`                             | Namespace observations and Tempo service names for a closed window up to 24 hours                                                                                        |
| `list_pod_signal_coverage`                          | Paginated running Pods with owner references, controller revision labels, claimed volumes, exact inspection selectors and LGTM counts for a closed window up to one hour |
| `pod_signal_coverage`                               | Namespace and Pod evidence for state metrics, scrape samples and Loki log counts, with optional Pod UID scoping for Tempo                                                |
| `pod_log_coverage`                                  | Recent Kubernetes container log sample counts for an exact Pod UID                                                                                                       |

Start a [fleet-observability-evidence AgentRun](../../argocd/applications/agents/fleet-observability-evidence-implspec.yaml)
with `namespace`, `subject`, `start`, `end` and `symptom`. `subject` is a workload, service or Argo Application
name. Use a closed UTC RFC 3339 window up to 24 hours. It correlates native observability evidence with Kubernetes,
GitOps, Auto Ontology catalog analyses and Agents engineering memory. Read the
[AgentRun creation guide](agentrun-creation-guide.md) for the Job and repository configuration.

Results include the backend, effective query parameters, observation time and a private Grafana URL. Use exact trace
IDs, real label values, and immutable release IDs to correlate evidence. Current Alertmanager state is a snapshot.
Agents controller and standard Codex Job traces record the emitting Pod's namespace, name, and UID on the
OpenTelemetry resource. The AgentRun namespace remains on the span as `agentrun.namespace` for lifecycle spans and
`agent.run.namespace` for trajectory spans. Use the Pod UID for exact trace attribution across Pod recreation.
Query Mimir's `ALERTS` series for historical firing state. A missing result requires checking collection, labels
and time bounds. See the [observability runbook](../../argocd/applications/observability/README.md) for collection
and retention details.

Use `list_pod_signal_coverage` to enumerate Galactic's running Pods in one Kubernetes list snapshot, optionally
scoped to a namespace. Reuse the same scope and time window with each `snapshot.next_cursor`.
Pass a row's `inspect_workload` arguments to that tool to join its exact Pod instance to live owners,
Argo and Kargo receipts, Service endpoints and bound volumes. The inspection rejects a reused Pod name.
Controller revision labels identify Kubernetes controller revisions when present. Use the running image ID
and applied Argo receipt to verify release provenance.
Use `workload_identity` for the ServiceAccount named by the Pod, its explicit automount setting, and the
containers configured to mount projected ServiceAccount tokens or a SPIFFE Workload API socket. A null token
audience uses the Kubernetes default. `inspect_workload` also resolves the current ServiceAccount UID and
automount setting, or returns its read error. To establish credential use, check runtime authentication evidence.
For Tengri slot Pods, `tengri_slot` verifies the matching allocation Lease by Pod UID. It distinguishes
unassigned pool slots from an assigned MicroVM when the Lease epoch, MicroVM name and UID match the
Pod's controller reference. It returns the Lease UID so the allocation evidence can be checked independently.
State samples and UID-tagged Tempo spans match the Pod UID in the fleet inventory. CPU and memory coverage counts
retained `kubelet-cadvisor` samples at the Pod cgroup, using its namespace, name, and cgroup identity.
Static mirror Pods use their kubelet configuration hash in the cgroup path. Supply `pod_uid` and, for a static Pod,
`static_pod_config_hash` from the inventory or workload inspection to `pod_signal_coverage`. Without a UID, that tool
counts Pod cgroup samples by namespace and Pod name.
Instrumented workloads attach Kubernetes Pod identity at export time using Downward API fields. Exact trace attribution
uses the UID recorded in Tempo so spans from a replaced Pod stay with their original workload instance.
The Restate StatefulSet uses a cluster and node name in its trace resource. For its running Pods,
`restate_trace_identity` reports the instance ID derived from the Pod's Downward API configuration and its
earliest attribution time. `restate_instance_spans` reports name-scoped spans that lack a Pod UID and returns
null when the requested window predates the Pod or Tempo cannot provide evidence.
For windows up to one hour, `fleet_signal_coverage.trace_identity` reports Tempo span counts with and without
Pod UID tags for each service name, service namespace, and version. Use Pod coverage to match a specific UID
and use verified native identifiers such as Restate node IDs where available.
Scrape samples and Loki lines match namespace and Pod name. Check `pod_existed_for_window` before attributing
name-scoped signals to a recently recreated Pod. For these Pod-scoped counts, zero means the source returned no matching
samples in the window. Null means the source read failed, with the error in `sources`. Tempo reports separate
resource-tagged and span-tagged counts. A span can appear in both.

`get_cluster_evidence` returns resource identities, controller references, image receipts and bounded status
projections. List resources by type and follow `next_cursor`. Provide namespace and name for a specific object.
For external traffic, start with `ingresses`, `traefik_ingress_routes`, or `istio_virtual_services`.
Follow the declared backend to its Kubernetes Service and use `inspect_workload` to verify live endpoints,
owner UIDs and delivery receipts. Use `istio_gateways` for configured listeners. Match a TLS reference to the
owning Certificate to find its issuer and readiness when cert-manager manages the certificate. Check the
Certificate's declared reflection namespaces when a route uses a replicated TLS Secret.
For running image evidence, use `inspect_workload` on a live Pod. It reports Kargo matches for the requested image
and the observed image ID separately, using the repository and digest.
For Flink streaming, use the active job's source vertex ID in `kafka_partition.vertex_id`. Pass the partition
number and its Flink metric label in `topic_label`, such as `torghut_quotes_v1` for Kafka's `torghut.quotes.v1`.
Check that the label maps to the intended Kafka topic in the source configuration. Flink normalizes metric labels,
which can collapse distinct topic names. Offsets are returned as decimal strings. An empty result means the vertex
returned no matching metric, and `-1` represents an unset offset. Checkpoint receipts, offsets and sink record
counts describe Flink progress. Verify persisted records against the destination when investigating delivery.
For a Service, inspect its EndpointSlice targets and readiness conditions. For a Pod, see the Services that list its UID
as a backend. `dependencies.declared_services` follows Service DNS names in literal and ConfigMap-backed
environment settings. It accepts URLs with `service.namespace.svc` or `service.namespace.svc.cluster.local`
and bare addresses, including comma-separated broker lists. With standard cluster DNS search, bare addresses
can also use `service:port` or `service.namespace:port`. The report includes the Service UID and ports,
container, variable, configured port, and ConfigMap key when available.
For YAML and JSON files selected with `-config.file` or `--config-file` flags in equals form,
the reader follows direct ConfigMap mounts and returns the setting path and ConfigMap key. These include
the Mimir and Tempo Kafka addresses and their Ceph object storage endpoints. The reader projects addresses
and their provenance and leaves the rest of the file in Kubernetes.
An opaque import or unavailable required ConfigMap marks the environment evidence incomplete. Use traces to
establish which services received traffic. Inspect each Service by UID to check its live backends.
The storage lookup follows named claims and validates that each bound volume's claim reference matches
the live PVC UID. For Rook RBD it follows the bound volume's pool reference and reports the live CephBlockPool.
Use `storageclasses` to check desired provisioning separately. An issue or truncation flag marks incomplete
dependency evidence.
For PostgreSQL, read the cluster and its completed backup receipt. The backup's `archive_service` identifies an
in-cluster S3 endpoint when configured. Inspect that Service for the CephObjectStore owner and live backends.
Record the backup ID, first recoverability point and WAL range. Verify recovered data in an isolated restore
before recording a successful recovery. [PostgreSQL restore runbook](../runbooks/cnpg-postgres-restore.md)
Workload inspection can follow controller UIDs through GitHub runner sets, Strimzi PodSets, Knative configurations,
Ceph, ClickHouse, KubeVirt, and cluster-scoped owners such as Nodes. If the runner cannot resolve an owner, it still
reports the declared API version, kind, name and UID. Strimzi cluster labels and GitHub listener runner-set
references are separate from verified controller links.
Use `pod_log_coverage` to distinguish recent container activity from missing Loki evidence. It samples up to 50 lines
and 16 KiB from the current container log with the existing triage identity. It returns timestamps and counts. Sample
limits, log rotation, and container restarts can affect the coverage. Use Loki for retained logs.
For a window within the last hour, set `sample_recent_logs` on `list_pod_signal_coverage` to sample up to 20 containers
per page for Pods without attributable Loki lines. Check `recent_logs` on each Pod for counts, read errors, and unsampled
containers. Use a smaller page or `pod_log_coverage` for containers outside the sample. `after_window_lines` counts
recent lines beyond the requested end that can occupy the limited sample.
The fleet investigation ImplementationSpec marks its Job for read-only memory. The memory gateway uses that
verified Job annotation to limit access to search, list, and get. Searches from these Jobs do not update note
access timestamps. Call `retrieve_memory` with `mode: lexical` when the embedding service is unavailable.
This mode searches note text without reporting a semantic distance.

The gateway reads these signals through the existing GET-only observability proxy with its fixed tenant, no caller
credentials or user-supplied destination, a 12-second deadline and a 256 KiB response limit. Narrow large queries
or open the result in Grafana. Live logs, spans, and metrics stay in their source backends. AnyPi and the separate
NVIDIA MCP and browser endpoints retain their existing catalog access. Use sanitized summaries in retained reports.

Each of the two gateway replicas admits two model calls at a time. Catalog reads bypass this queue.
The 45-second deadline for a question includes queueing, any retry delay and reading the answer.
The stdio bridge allows 55 seconds and Codex allows 65. A timeout identifies the stage and is never retried.

`ask_question` closes the stream on the terminal result. HTTP 200 alone does not establish success.
The gateway retries stateless chat once for HTTP 429, 502, 503, 504 or a typed ReAct `UpstreamModelError`
if backoff and `Retry-After` fit the original deadline. Two consecutive model failures pause chat on that
replica for 30 seconds. On `upstream_model_unavailable`, respect `retryAfterSeconds` and check Flamingo
readiness before resubmitting. The catalog and frontend health checks do not test model availability.
Question error logs include the error code and any HTTP rejection status, not prompts or upstream error text.

The Bayn and OpenCode **research** policies permit TCP to the authenticated frontend and NVIDIA MCP
pods on ports 3000 and 3003 only. Kubernetes NetworkPolicy does not enforce HTTP methods; allowing
research pods to reach the private backend on port 3001 would bypass frontend authorization. The
research rules add connectivity, not MCP client configuration or credentials. Do not share the
gateway API key with them. Bayn execution policy and identities are unchanged.

## Activate in GitOps

1. Confirm the [promoted controller and Codex runner images](../release-automation.md) contain the
   gateway entrypoint and bridge binary. Keep `autoOntologyMcpGateway.enabled: false` until the
   credentials and images are ready.
2. Create an Auto Ontology API token from an account with only the necessary catalog reads and chat
   permission. With the [Galactic context verified](../runbooks/galactic-kubernetes-access.md), seal
   the token for the exact name and namespace below. Run without shell tracing; only the encrypted
   YAML belongs in Git.

   ```bash
   set -euo pipefail
   set +x
   read -rsp 'Auto Ontology API token: ' token
   printf '\n'
   printf '%s' "$token" |
     kubectl -n agents create secret generic auto-ontology-mcp-token \
       --from-file=AUTO_ONTOLOGY_API_TOKEN=/dev/stdin --dry-run=client -o yaml |
     kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets --format=yaml \
       > argocd/applications/agents/auto-ontology-mcp-token-sealedsecret.yaml
   unset token
   ```

   Add `auto-ontology-mcp-token-sealedsecret.yaml` to the Agents Kustomization. Review and sync it
   before enabling the gateway, and verify `kubectl -n agents get secret auto-ontology-mcp-token`
   without printing Secret data.

3. Set `autoOntologyMcpGateway.enabled: true` in
   [Agents values](../../argocd/applications/agents/values.yaml). Render with Helm 3 and verify that
   the Deployment reads `AUTO_ONTOLOGY_API_TOKEN` only from the SealedSecret's resulting Secret.
   Once this revision is synced, verify both gateway Pods are Ready. The pod probe checks API access;
   compilation or ingestion status is reported only by the tool.
4. Configure `spec.workload` and the `auto_ontology` entry in `threadConfig.mcp_servers` in
   [the standard Codex AgentProvider](../../argocd/applications/agents/codex-agentprovider.yaml) as
   shown below. Merge these fields into the existing manifest; keep the existing model, `effort: max`,
   and remaining settings. Keep the separate Kubernetes API token opt-in for [read-only triage](runbooks.md#agentrun-triage-access).
   The AgentRun controller projects the MCP token with its own audience. The MCP server accepts only the configured
   service account.

   ```yaml
   spec:
     workload:
       serviceAccountName: codex-auto-ontology-runner
       automountServiceAccountToken: true
       serviceAccountToken:
         audience: agents.proompteng.ai/auto-ontology-mcp
         expirationSeconds: 600
         mountPath: /var/run/secrets/agents-auto-ontology-mcp
     adapter:
       codex:
         threadConfig:
           mcp_servers:
             auto_ontology:
               command: /usr/local/bin/auto-ontology-mcp-bridge
               required: false
               startup_timeout_sec: 15
               tool_timeout_sec: 65
               env_vars: [AGENTS_MCP_IDENTITY_TOKEN_PATH]
               env:
                 AUTO_ONTOLOGY_MCP_GATEWAY_URL: http://agents-auto-ontology-mcp-gateway.agents.svc.cluster.local:8080/mcp
   ```

   The [Ultra AgentProvider](../../argocd/applications/agents/agy-ultra-agent.yaml) uses
   `agy-ultra` and mounts the equivalent stdio configuration at
   `/root/.gemini/config/mcp_config.json`.
   The [AnyPi AgentProvider](../../argocd/applications/agents/anypi-agentprovider.yaml) uses
   `anypi-auto-ontology-runner` and points the Pi client at the projected token file.
   AnyPi disables the default Kubernetes API token.

## Verify and roll back

Launch a new [canary AgentRun](agentrun-creation-guide.md) for each enabled provider. Confirm its Job has
the projected token with the expected audience but not the Auto Ontology token. In the run, list
the tools, call `check_readiness` and `search_terms`, and use `check_answerable` then `ask_question`
for one known fixture when the catalog is ready. Confirm the expected answer and no saved
conversation. The HTTP gateway must reject anonymous requests and requests with a different token
audience. Preserve the MCP gateway egress rules when updating the separate AgentRun triage policy.

To roll back, first remove the Auto Ontology configuration from the enabled providers. Then
disable the Helm gateway. Rotate a compromised API token at the issuer and recreate the SealedSecret;
the gateway reads the Secret at startup, so roll the Deployment through GitOps after rotation.
