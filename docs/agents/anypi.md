# Anypi

Anypi is the lightweight Agents provider for running Pi as an autonomous coding
harness against the self-hosted Flamingo model.

## Runtime Contract

- Provider: `anypi`
- Agent: `anypi-agent`
- Binary: `/usr/local/bin/anypi-runner`
- Runtime type: `job`
- Default provider workload image: promoted by Kargo into `argocd/applications/agents/anypi-agentprovider.yaml` (`spec.workload.image`, baseline `registry.ide-newton.ts.net/lab/anypi:a5796fc2b@sha256:4e4e7ac9f646c061baaa7478ae42bf3acefc2ab46b2640ffa52b677cb8ed86ca`)
- Default model endpoint: `http://flamingo.flamingo.svc.cluster.local/v1`
- Default model: `qwen38-flash-next-flamingo`
- Supported workload image platforms: `linux/amd64`, `linux/arm64`

The provider is an Agents `exec` provider. The controller mounts
`/workspace/run.json`, injects `VCS_*` and `GH_TOKEN/GITHUB_TOKEN`, then starts
the Anypi binary directly. Anypi clones the repository, checks out the AgentRun
head branch, invokes Pi through the TypeScript SDK, validates the result,
commits, pushes, and opens or updates a PR.

Normal Anypi AgentRuns should omit `spec.workload.image`. The controller
resolves the image from `AgentProvider/anypi.spec.workload.image`.

## Pi SDK Configuration

Anypi embeds `@earendil-works/pi-coding-agent` with `createAgentSession()`.

- `ANYPI_TOOLS=all` enables the full built-in coding tool set: `read`, `bash`,
  `edit`, `write`, `grep`, `find`, `ls`.
- AgentRuns also expose the read-only `auto_ontology_*` tools through the
  [Agents MCP gateway](auto-ontology-mcp.md). AnyPi reads the projected
  workload token for each gateway request.
- `ANYPI_REQUIRED_TOOLS` is checked before clone/model work. The default image
  contract includes `bash`, `bun`, `git`, `gh`, `jq`, `node`, `python3`, `rg`,
  `uv`, `mise`, `helm`, and `kustomize`.
- `ANYPI_MODEL=qwen38-flash-next-flamingo` targets the Qwen3.8 Flash-Next NVFP4 Flamingo endpoint.
- `ANYPI_CONTEXT_WINDOW=229376` and `ANYPI_MAX_TOKENS=32768` fit inside the
  current 262K production serving profile.
- `ANYPI_THINKING_LEVEL=medium` enables Qwen thinking for non-trivial coding
  work.
- Generated Pi `models.json` marks the model as `reasoning: true` and uses
  `thinkingFormat: "qwen-chat-template"`, so Pi sends
  `chat_template_kwargs.enable_thinking` and preserves Qwen thinking across
  turns.
- `ANYPI_PROMPT_VARIANT` selects the runner-owned system prompt candidate.
  Valid values are `minimal`, `finish-gated`, `repair-loop`, and `strict-repo`.
- `ANYPI_ALLOW_SYSTEM_PROMPT_OVERRIDE=false` keeps Agent-owned prompt drift from
  bypassing prompt-variant evaluation.
- Sessions are persisted under `/workspace/.anypi/sessions`; the active session
  file path is written into `/workspace/.agent/status.json`.
- `ANYPI_MODEL_READY_TIMEOUT_SECONDS=1800` makes the runner wait for
  `GET /v1/models` before starting Pi.
- `ANYPI_PI_PROMPT_TIMEOUT_SECONDS=1800` bounds each Pi SDK prompt attempt.
- `ANYPI_VALIDATION_POLICY=append` combines inferred service checks,
  run-provided checks, and provider checks. The runner refuses to continue when
  the only validation command is `git diff --check`.
- `ANYPI_VALIDATION_REPAIR_ATTEMPTS=2` gives Pi two bounded repair passes when a
  validation command fails.
- `ANYPI_NO_CHANGE_REPAIR_ATTEMPTS=2` gives Pi two bounded continuation prompts
  if a session exits without leaving code changes.
- `ANYPI_CI_REPAIR_ATTEMPTS=1` makes the runner wait for required GitHub checks
  after opening the PR and run one bounded repair pass if those checks fail.

## Prompt Contract

The system prompt is a measured runner artifact, not an Agent-owned prose blob.
The deployed provider uses the `repair-loop` variant selected in the June 2026 evaluation.

Prompt variants are intentionally small and repo-focused. They do not mention
Anypi, yolo mode, Kubernetes, Flamingo, or the Pi SDK. Runtime details stay in
runner config and logs, not in the model-facing behavioral contract.

Status evidence is written to `/workspace/.agent/status.json`: model,
providerModel, thinkingLevel, contextWindow, maxTokens, promptVariant,
promptHash, requiredTools, validations, CI result, session files, commit, and
pull request.

## Live Steering and Supervision Contract

Anypi supports live `AgentRun` supervision (`agentctl inspect`, `agentctl steer`,
and Agents HTTP/MCP supervision endpoints) using the provider-agnostic HTTP
steering protocol documented in
[Live AgentRun supervision](agentrun-supervision.md).

When the controller launches any `AgentProvider` Job or workflow step with
`AGENTS_STEERING_RUNNER_URL` configured, it projects a Pod-bound read-only
service account token (audience `agents-steering`, 600s TTL) at
`/var/run/secrets/agents-steering/token` and injects:

- `AGENT_RUN_NAME`
- `AGENT_RUN_NAMESPACE`
- `AGENT_RUN_UID`
- `AGENT_RUN_POD_NAME`
- `AGENTS_STEERING_RUNNER_URL`
- `AGENTS_STEERING_TOKEN_PATH`

Any custom runner or provider can integrate by polling and acknowledging against
the internal runner listener with `Authorization: Bearer <token>` (read fresh
from `AGENTS_STEERING_TOKEN_PATH` on each request, redirects disabled) and
`x-agent-run-uid: <AGENT_RUN_UID>`:

- `GET /v1/agent-runs/<name>/steering?namespace=<ns>&runner=true&after=<seq>`
- `POST /v1/agent-runs/<name>/steering/<directive-id>/ack?namespace=<ns>` with
  `{ "status": "delivered" | "applied" | "rejected", "note"?: "..." }`

In Anypi:

- **`steer`**: Calls Pi SDK's native `session.steer()` mid-turn while streaming;
  if received between turns, runs a follow-up Pi turn in the same worktree before
  validation/commit.
- **`interrupt`**: Calls `session.abort()` on the active Pi turn and immediately
  runs the directive as the next prompt turn in the same worktree.
- **`pause` / `resume`**: Holds at the next turn boundary (between Pi turns,
  validation, commit/push, and repair loops) while continuing to poll and emit
  paused heartbeat telemetry.
- **Supervision telemetry**: Emits structured JSONL `heartbeat`, `tool`,
  `steering_directive`, and path-only `workspace_diff` events to stdout so
  `agentctl inspect` surfaces model, effort, token usage, active tools, pause
  state, and workspace diff. Steering is strictly opt-in via env vars; local CLI
  runs without steering env vars behave identically with zero overhead.

## Release Automation

`registry.ide-newton.ts.net/lab/anypi` is enrolled in Galactic's committed CI/CD
and Kargo automatic promotion pipeline as the fifth synchronized image in the
`agents` release set:

1. Merges to `main` touching `services/anypi/**` (or other `agents` runtime inputs)
   trigger `.github/workflows/agents-build-push.yml`.
2. The `anypi-image` job builds `services/anypi/Dockerfile` from a Turbo-pruned
   context natively on `arc-amd64-tmpfs` (`linux/amd64`) and `arc-arm64-tmpfs` (`linux/arm64`)
   using BuildKit (`buildctl`), pushing non-discoverable preparation tags
   (`prepare-sha-<sha>-run-<run-id>-<arch>`) stamped with
   `org.opencontainers.image.{source,revision,created}` labels.
3. The terminal `publish-kargo-receipts` job runs only after both `write-values`
   (the four Nix Agents images plus `agents-values` artifact upload) and
   `anypi-image` succeed. It assembles and verifies the multi-architecture
   `lab/anypi` receipt index with `ai.proompteng.github-actions-run-id` and
   `ai.proompteng.github-actions-build-conclusion=success`, then exposes the
   synchronized immutable `kargo-sha-<40>-run-<run-id>` alias across all five
   images together.
4. `Warehouse/agents` in `agents-release` discovers the complete five-image
   receipt cohort and creates Freight; `Stage/agents` validates matching tags,
   updates `argocd/applications/agents/anypi-agentprovider.yaml`
   (`spec.workload.image`) alongside `values.yaml` on the `kargo/agents` branch,
   and reconciles the `agents` Argo CD Application.

## AgentRun Example

```yaml
apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  name: anypi-torghut-quality-20260616
  namespace: agents
spec:
  agentRef:
    name: anypi-agent
  implementation:
    inline:
      summary: Improve Torghut diff coverage reporting
      text: |
        Improve services/torghut/scripts/check_diff_coverage.py so uncovered executable changed lines are reported
        with actionable file:line details. Add regression tests in services/torghut/tests/test_check_diff_coverage.py.
        Run the focused tests and leave the worktree changed for the runner to commit.
  runtime:
    type: job
  ttlSecondsAfterFinished: 86400
  vcsRef:
    name: github
  vcsPolicy:
    required: true
    mode: read-write
  parameters:
    repository: proompteng/lab
    base: main
    head: codex/anypi-torghut-quality-20260616
    validationCommands: |
      git diff --check
      cd services/torghut && uv sync --frozen --extra dev
      cd services/torghut && uv run --frozen ruff format --check app tests scripts migrations
      cd services/torghut && uv run --frozen pytest tests/test_check_diff_coverage.py -q
      cd services/torghut && uv run --frozen pyright --project pyrightconfig.json
      cd services/torghut && uv run --frozen pyright --project pyrightconfig.alpha.json
      cd services/torghut && uv run --frozen pyright --project pyrightconfig.scripts.json
  secrets:
    - github-token
  workload:
    resources:
      requests:
        cpu: '2'
        memory: 4Gi
        ephemeral-storage: 12Gi
      limits:
        memory: 12Gi
        ephemeral-storage: 24Gi
```
