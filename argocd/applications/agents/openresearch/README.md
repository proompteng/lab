# OpenResearch

Open [OpenResearch](https://openresearch.ide-newton.ts.net/) from the owner's Tailscale account.

One container runs the upstream [OpenResearch CLI](https://github.com/alphaXiv/OpenResearch) with `orx up`. Projects and the database live on the `research-workspace` volume.

The terminal has no login of its own. The Tailscale Ingress uses the existing owner-only `tag:private` grant and terminates HTTPS. Only its pod can reach the internal `webresearch` listener on the cluster's Traefik. The route checks the owner, hostname and browser origin before translating Host and Origin to the HTTP address accepted by OpenResearch. Keep the listener off the public load balancer.

## GPU compute

The local OpenResearch backend uses one time slice of Turin's RTX PRO 6000 Blackwell. Each project
still runs on the same machine. Check free VRAM with `nvidia-smi` before sizing an experiment.
Other applications use this GPU and share its memory. Prefer CPU for small tabular backtests.

Run `orx-colab status` in the OpenResearch terminal to check Google's subscription and eligible
GPU shapes without allocating a runtime. Colab runs through the [Agents gateway](../../../../docs/agents/colab-mcp.md).
It is available from the experiment command on the local backend. An explicit
`orx-colab run --gpu <accelerator> --shape <shape> experiment.py` sends the contents of that
self-contained Python file to Google and consumes Colab units. The command prints JSON and releases its own
runtime on exit. Only send code and inputs approved for processing in Colab. The dashboard has no
Google credentials, Kubernetes API token or authority to create Jobs.

## Agents Shell

OpenResearch registers the existing Agents Shell MCP server for Antigravity and Codex on startup.
Workers can use the full tool catalog, including administrative operations. Any code running in
the private dashboard can exercise that authority. Keep the dashboard owner-only and use trusted
projects. The server runs commands with its existing GitHub, infrastructure and cluster access.

Use `repo_session_open` with a distinct name per worker to open a fresh branch of
`proompteng/lab`. Use the returned session ID for edits, tests, Git and GitHub CLI commands.
The local research project and the remote repository have separate worktrees.

All clients connect to the same Agents Shell `/mcp` endpoint. The bridge rereads its projected
token for each request. The token audience matches the Shell resource URL. Each gateway's
`MCP_DEPLOYMENT_BINDINGS` maps namespace and service account to the allowed Deployment.
Kubernetes verifies the token and the gateway checks the live Pod, ReplicaSet and Deployment.
Remove the binding from the relevant gateway to revoke access. Colab uses its own audience.
