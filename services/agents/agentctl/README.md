# agentctl

`agentctl` is the CLI for managing Agents primitives through the Agents control plane. It defaults to Kubernetes
API access using the current kube context; gRPC is optional for direct Agents gRPC access.

## Install

### npm

```bash
npm install -g @proompteng/agentctl
npx @proompteng/agentctl --help
```

### Homebrew

```bash
brew tap proompteng/tap
brew install proompteng/tap/agentctl
```

## Modes

- **Kube mode (default):** uses kubeconfig + context and shells out to `kubectl` (JSON output). Requires `kubectl` on PATH.
- **gRPC mode (optional):** uses the Agents gRPC endpoint; enable with `--grpc` or `AGENTCTL_MODE=grpc`.

## Quickstart

### Kube mode (default)

```bash
agentctl status
agentctl diagnose
agentctl fleet
agentctl run list --active -o wide
agentctl get agent
agentctl get impl
```

### gRPC mode

```bash
kubectl -n agents port-forward svc/agents-grpc 50051:50051
agentctl --grpc --server 127.0.0.1:50051 status
```

### Help & discovery

```bash
agentctl help
agentctl examples
agentctl help run
agentctl get --help
```

## Configuration

The CLI reads configuration from `~/.config/agentctl/config.json` (or `$XDG_CONFIG_HOME/agentctl/config.json`).

`agentctl config view` masks tokens by default; use `--show-secrets` to display them.

Supported fields:

```json
{
  "address": "agents-grpc.agents.svc.cluster.local:50051",
  "namespace": "agents",
  "token": "optional-shared-token",
  "tls": false,
  "kubeconfig": "/path/to/kubeconfig",
  "context": "my-context"
}
```

Environment overrides:

- `AGENTCTL_SERVER` (preferred)
- `AGENTCTL_ADDRESS`
- `AGENTCTL_MODE` (`grpc` or `kube`)
- `AGENTCTL_NAMESPACE`
- `AGENTCTL_TOKEN`
- `AGENTCTL_TLS` (`1` to enable TLS)
- `AGENTCTL_KUBECONFIG`
- `AGENTCTL_CONTEXT`
- `AGENTS_GRPC_ADDRESS` (server-side default if set)
- `AGENTS_GRPC_TOKEN` (server-side token fallback if set)
- `AGENTCTL_CA_CERT` (path to CA cert, optional)
- `AGENTCTL_CLIENT_CERT` / `AGENTCTL_CLIENT_KEY` (mTLS, optional)

## Usage

```bash
agentctl examples
agentctl version
agentctl version --client
agentctl auth login
agentctl auth status
agentctl config view
agentctl config view --show-secrets
agentctl config init
agentctl config set --namespace agents --address 127.0.0.1:50051
agentctl config set --tls
agentctl --grpc --server 127.0.0.1:50051 status
agentctl completion install zsh

agentctl get agent
agentctl get agent <name>
agentctl describe agent <name>
agentctl list agent --selector app=demo
agentctl watch agent --interval 5
agentctl apply -f agent.yaml
agentctl delete agent <name> --yes
agentctl explain agent

agentctl get impl
agentctl create impl --text "..." --summary "..." --source provider=github,externalId=...,url=...
agentctl create impl --text @impl.md --summary "..."
agentctl create impl --text - --summary "..." < impl.md
agentctl init impl --apply
agentctl describe impl <name>
agentctl watch impl
agentctl apply -f impl.yaml
agentctl delete impl <name> --yes

agentctl get source
agentctl get source <name>
agentctl describe source <name>
agentctl watch source
agentctl apply -f source.yaml
agentctl delete source <name> --yes

agentctl get memory
agentctl get memory <name>
agentctl describe memory <name>
agentctl watch memory
agentctl apply -f memory.yaml
agentctl delete memory <name> --yes

agentctl get orchestration
agentctl get orchestration <name>
agentctl describe orchestration <name>
agentctl apply -f orchestration.yaml

agentctl get orchestrationrun
agentctl get orchestrationrun <name>
agentctl describe orchestrationrun <name>
agentctl apply -f orchestration-run.yaml

agentctl get tool
agentctl get tool <name>
agentctl describe tool <name>
agentctl apply -f tool.yaml

agentctl get signal
agentctl get signal <name>
agentctl describe signal <name>
agentctl apply -f signal.yaml

agentctl get schedule
agentctl get schedule <name>
agentctl describe schedule <name>
agentctl apply -f schedule.yaml

agentctl get artifact
agentctl get artifact <name>
agentctl describe artifact <name>
agentctl apply -f artifact.yaml

agentctl get workspace
agentctl get workspace <name>
agentctl describe workspace <name>
agentctl apply -f workspace.yaml

agentctl run submit --agent <name> --impl <name> --runtime <type>
agentctl init run --apply --wait
agentctl run codex --prompt-file task.md --repo owner/repo --base main --head codex/task --verify
agentctl run submit --agent agy-ultra --runtime job --prompt-file task.md --repo owner/repo --base main --head codex/task --verify
agentctl run batch --spec runs.yaml --verify --concurrency 8
agentctl run list --agent agy-ultra --stale -o wide
agentctl run summary <name> --json
agentctl inspect <name> [--json]
agentctl steer <name> --message "Use the existing test fixture." --wait --timeout 30
agentctl steer <name> --mode pause
agentctl steer <name> --mode resume
agentctl get run
agentctl get run <name>
agentctl describe run <name>
agentctl list run --phase Succeeded
agentctl watch run --runtime workflow
agentctl run wait <name> --timeout 10m --interval 2s
agentctl run logs <name> -f --tail 100 --timestamps
agentctl run cancel <name>
```

Notes:

- `apply` accepts `-f -` to read manifests from stdin.
- `create impl --text` accepts inline text, `@file`, or `-` for stdin.
- Use `--dry-run` with `apply` or `delete` to preview changes.
- Use `--yes` to skip confirmation prompts (required for apply/delete in non-interactive contexts).

By default, `agentctl` targets the Kubernetes API using your kube context. Use `--grpc` (or `AGENTCTL_MODE=grpc`) plus
`--server` (or `--address`) to target the Agents gRPC endpoint. `--output` supports `table` (default), `wide`, `json`,
`yaml`, `yaml-stream`, and `text`. In kube mode `describe run` defaults to a human summary with Job/Pod details and
recent Events; use `-o json` or `-o yaml` for the raw AgentRun. Other `describe` commands still default to YAML.

In kube mode, `status` shows control-plane health and run/runtime desync counts; `diagnose` adds next steps.
`fleet` (also `capacity`) shows namespace load, node capacity, and controller limits. For non-interactive Codex runs,
use `--inline-prompt` or `--prompt-file` to submit the task verbatim. Do not pass `--param prompt=...`. `--verify` checks
the Pod's inherited provider identity, projected MCP token mount, and rendered prompt; if verification fails after
submission, inspect the reported run instead of resubmitting.

### Fleet dispatch and summaries (Kubernetes)

Use `agentctl run batch --spec runs.yaml` with `AgentRun` manifests in YAML documents separated by `---`, a YAML or
JSON array, or a Kubernetes `List`. Use the selected namespace, specify `metadata.name` or `metadata.generateName`,
and put each task in `spec.implementation.inline.text` or a referenced `ImplementationSpec`. For example:

```yaml
apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  generateName: docs-check-
spec:
  agentRef:
    name: codex-agent
  runtime:
    type: job
  parameters:
    repository: owner/repo
    base: main
    head: codex/docs-check
  implementation:
    inline:
      text: Check that the installation examples match the current CLI.
```

The CLI rejects head branch collisions across runs targeting the same repository (including workflow steps),
`serviceAccount` and `serviceAccountName` overrides, and missing task text. It then uses Kubernetes server-side dry runs
to validate every manifest before creating any run. `--concurrency` bounds each stage (default 8). `--verify` checks
the mounted prompt and inherited identity on each submitted run’s runner Pod. The table shows the node if the Pod
has been scheduled; `-` means no placement was observed. If a create or verification fails after preflight, the
command reports the outcomes for the whole batch and exits nonzero. Inspect the reported runs before retrying; a
failed request does not roll back other submissions.

Use `agentctl run summary NAME` or `agentctl run summary NAME --json` to read the current runner Pod’s logs. The summary
shows run and workload phase, node, duration, model and effort, cumulative token counts, VCS branches, detected GitHub
PR links, and the assistant message. It omits raw tool output and redacts credentials. When the logs or terminal
status are incomplete, the summary identifies an unconfirmed or partial message rather than treating it as final.

### Live steering

Use [the supervision guide](https://github.com/proompteng/lab/blob/main/docs/agents/agentrun-supervision.md)
for directive semantics and permissions. For these two commands, an HTTPS URL passed to `--server`
selects the Agents HTTP endpoint. Set `AGENTCTL_TOKEN` to a Kubernetes bearer token for the operator.
The default is direct kube mode; `--kube` or an explicit `--context` keeps that mode.

### Port-forwarding

Port-forward example:

```bash
kubectl -n agents port-forward svc/agents-grpc 50051:50051
agentctl --grpc --server 127.0.0.1:50051 status
```

## Migration guide (breaking changes)

- `agentctl <resource> list` → `agentctl get <resource>` (or `agentctl list <resource>`)
- `agentctl <resource> get <name>` → `agentctl get <resource> <name>`
- `agentctl <resource> describe <name>` → `agentctl describe <resource> <name>`
- `agentctl <resource> watch` → `agentctl watch <resource>`
- `agentctl <resource> apply -f <file>` → `agentctl apply -f <file>`
- `agentctl <resource> delete <name>` → `agentctl delete <resource> <name> --yes`
- `agentctl impl init` → `agentctl init impl`
- `agentctl impl create` → `agentctl create impl`
- `agentctl run get/describe/watch` → `agentctl get|describe|watch run`; `run list` is an alias for `list run`.
- `agentctl run init` → `agentctl init run`
- `agentctl run google` → removed; use `agentctl run submit --agent agy-ultra --runtime job` (no implicit secret injection).

## Build

```bash
bun run build         # builds dist/agentctl.js
bun run build:bin     # builds dist/agentctl-<os>-<arch> + dist/agentctl for host
bun run build:bins    # builds all platform binaries
bun run build:release # builds archives + checksums in dist/release
```

The npm entry uses the installed `@grpc/proto-loader` package so its protobuf serializers retain Node Buffer support.
The standalone binaries bundle all dependencies.

## Release (npm + Homebrew)

1. Build binaries for each target platform:

```bash
bun run build:release
```

2. Publish npm package:

```bash
npm publish --access public
```

3. Upload `dist/release` artifacts to a GitHub release and update the Homebrew formula.
   The build writes a ready-to-commit formula at `dist/release/agentctl.rb` when all targets are built.

### Swarm coordination

Swarm commands use the dedicated Agents HTTP gateway, not gRPC. Port-forward it and supply a short-lived Kubernetes
bearer token in `AGENTCTL_TOKEN`. The caller needs `list` on Swarms for discovery, `get` for reads, and `patch` for
roster changes and board posts. Runner tokens cannot act as operators.

```bash
kubectl -n agents port-forward svc/agents-swarm 8092:8092
export AGENTCTL_SERVER=http://127.0.0.1:8092

agentctl swarm list
agentctl swarm status platform-review
agentctl swarm board platform-review --since 0 --limit 20
agentctl swarm board platform-review --seqs 2,7
agentctl swarm post platform-review --text '@verifier check the evidence in #7'
agentctl swarm add platform-review review --provider anypi --brief 'Verify each slice' --task api --task helm
agentctl swarm models platform-review --all
agentctl swarm model platform-review review-1 --provider codex --reason 'Switch review shard to Codex'
agentctl swarm kill platform-review review-2
```

`swarm kill` keeps the workspace unless an operator passes `--cleanup-workspace`. It never removes a remote branch.
