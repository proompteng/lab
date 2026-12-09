# Live AgentRun supervision

Use inspection to see what a runner is doing and steering to change its next action without replacing its Pod
or workspace. Codex, Google, and Anypi runners support steering in Jobs, including active Jobs in a workflow run,
and the controller projects the same steering identity and environment contract into every `AgentProvider`.
AgentRuns created before the steering endpoint and runner were enabled do not poll for directives.

```sh
agentctl --context my-context -n agents inspect my-run
agentctl -n agents inspect my-run --json

agentctl -n agents steer my-run --message 'Use the existing test fixture.' --wait --timeout 30
agentctl -n agents steer my-run --mode interrupt --message 'Stop the current turn and revise the patch.'
agentctl -n agents steer my-run --mode pause
agentctl -n agents steer my-run --mode resume
```

The snapshot shows phase and elapsed time, model and effort, tokens and quota when the provider reports them,
and the last five reasoning-summary and tool events. Active tools older than five minutes are marked as stalled;
this is an observation, not an automatic timeout. MCP counts are grouped by the reported server, such as
Colab and Auto Ontology. Workspace diff lists up to 24 paths changed since the checkout, including untracked
files and commits made during the run. It does not include file contents or patch hunks. Live snapshots come
from the bounded runner heartbeat in Pod logs. Completed runs use the terminal snapshot in AgentRun status
when available. The output identifies unavailable telemetry and includes the last heartbeat time.

In Grafana's **Agents Trajectories & Harness Health** dashboard, enter an exact AgentRun name to see the
prompt-cache ratio from its heartbeats and the Tempo link for each Codex turn. A turn trace starts at
`codex.turn.start`; its `codex.turn` span records elapsed time, token usage since the previous turn's
reported total, and completed tool failures. Use `agent.run.name` to find turns in Tempo and
`agent.run.trace_id` to correlate them with the run anchor. The heartbeat retains the run anchor's trace ID.
Run identities stay in logs and traces rather than Prometheus labels. The active-age percentiles use
running AgentRuns with known start times at the last controller snapshot. Completed duration percentiles
use terminal observations.

These two commands can also use the Agents HTTP service. Use an HTTPS URL or a local port-forward and set
`AGENTCTL_TOKEN` to a Kubernetes API bearer token for the operator identity, not a gRPC shared token.

```sh
agentctl --server https://agents.k8s.proompteng.ai -n agents inspect my-run
```

- `POST /v1/agent-runs/:name/steer` takes `mode` and optional `message`. `steer` and `interrupt` require a
  nonempty message, limited to 16 KiB after trimming.
- `GET /v1/agent-runs/:name/steering` returns the current snapshot and the directive queue. Use
  `snapshot=false` to read the queue alone. Both endpoints accept `namespace`, defaulting to `agents`.
- The Agents MCP tools `inspect_agent_run` and `steer_agent_run` take the Kubernetes resource name, not a
  projection ID. A URL-only control-plane MCP connection can create and read projection records but cannot
  inspect or steer. Use the [authenticated operator connection](codex-mcp-agents.md#authenticated-inspection-and-steering).

## What an acknowledgement means

- **Steer.** Codex sends the directive to the active turn when supported; otherwise it starts a follow-up turn
  on the same thread. Anypi calls Pi's native `session.steer()` mid-turn while streaming, or runs a follow-up
  turn in the same worktree at an idle boundary. Google sends the directive in a follow-up session, resuming
  the previous conversation when its ID is available.
- **Interrupt.** Codex requests turn interruption and waits for the turn to stop. Anypi aborts the active Pi
  session with `session.abort()`. Google sends `SIGINT` to its current CLI process group and waits for it to
  exit. The corrective turn starts in the existing workspace. Google includes a bounded prior-step summary.
- **Pause and resume.** Pause sets a gate at the next turn boundary. It does not suspend a running command or
  stop the heartbeat. Resume releases the gate. Any existing Job or workflow deadline still applies.

`queued` means the ConfigMap write succeeded. `delivered` means the runner claimed the directive.
`applied` means the provider accepted the input or the runner set the pause/resume gate, not that the model
followed the instruction. `rejected` includes a short note. `--wait` exits nonzero on rejection or timeout
and prints the last known status; a timeout does not cancel or resubmit the directive.

A replacement Pod does not replay an unconfirmed delivery from a previous Pod. Inspect any directive left
in `delivered` before deciding to send a new one. Older acknowledged entries are evicted if the bounded
queue fills; pending work and the latest applied pause/resume gate are retained.

## Access and deployment

Direct kube mode uses the current caller's AgentRun and ConfigMap access, plus Pod and Pod-log read access
for inspection. It records the identity returned by Kubernetes, not a caller-supplied sender. In HTTP mode,
the controller verifies a Kubernetes TokenReview and checks `get` on the named AgentRun for inspection and
`get` plus `patch` for enqueue. Bound AgentRun runners cannot act as HTTP operators.

The runner listener is separate from the operator API. It accepts only polling and acknowledgement calls
with a projected Pod token for the steering audience, and verifies the Pod UID, current Job UID and AgentRun
UID before touching the queue. No inbound port or ConfigMap RBAC is added to runner Pods. The queue is stored
in an AgentRun-owned ConfigMap and is garbage-collected with the run. Do not put credentials in a directive.

Use the controller's existing ConfigMap permissions and grant only the control-plane service account
`create` on TokenReviews and SubjectAccessReviews. Set `AGENTS_STEERING_RUNNER_PORT` and
`AGENTS_STEERING_RUNNER_URL` for the controller and route the internal service to that port. The production
GitOps configuration does this. A missing or temporarily unreachable steering endpoint does not fail a
normal runner turn. Codex and Google keep steering transport failures out of heartbeat `lastError`.
Their `steering_unavailable` warning distinguishes three consecutive failed polls from acknowledgement
failures, with at most one warning per operation every five minutes. Directive rejections still have their own status.
