# AgentRun development environment

The production Codex Job uses the single `agents-codex-runner` Nix image. Its tools are defined in
`nix/images/agentrun-tools.nix` and composed by `nix/images/agents.nix`. The retired runner Dockerfile is removed.

The image includes the official Codex executable and app-server adapter, Bun and Node, the repository's Nix-pinned
Rust compiler/Cargo/rustfmt/Clippy, Buf, the C/C++ compiler, CMake, protobuf compiler, OpenSSL, UUID tools, ripgrep,
the existing patch helper and standard `/usr/bin/env` interpreter path. The image includes `uv`,
`python3`, `git`, `gh`, and `jq` on its configured PATH. It provides the standard glibc loader path
for uv-managed Linux CPython and puts the Nix GCC runtime and zlib on `LD_LIBRARY_PATH` for
manylinux wheels. Installing a wheel does not require locating libraries under `/nix/store`.

Agent Shell and Codex AgentRuns use [Poteto's official pstack](https://github.com/cursor/plugins/tree/main/pstack).
Both builds verify the archive against [source.json](../../services/agents/scripts/pstack/source.json) and run
[the Codex adapter](../../services/agents/scripts/pstack/build.py). It keeps the playbooks and agent briefs,
maps skill calls to `$skill`, and defaults workers to the current Codex model. Cursor-only integrations
require an available equivalent. Agent Shell links the skills into `$HOME/.agents/skills` on startup.

The runner shares the pinned `pstack` bundle from agents-shell at `/opt/agents-shell/pstack`. Before starting Codex
app-server it links the bundled skills into the pod's writable `$CODEX_HOME/skills` (normally `~/.codex/skills`),
preserving any existing entries. The runner uses the bundle when present. `AGENTS_RUNNER_PSTACK_ENABLED=true`
requires the bundle at startup; `false` skips linking.

Before launching app-server, the runner validates the run payload and prompt, checks the executable and workspace, and
checks the managed Codex auth file or API key. A VCS checkout needs a configured workspace and Git remote; read-write
HTTP(S) runs also need credentials. Checkout commands are noninteractive and time out rather than waiting for input.

On `SIGTERM` (`143`) or `SIGINT` (`130`), the runner stops subprocesses and gives terminal telemetry and retained logs
a bounded best-effort flush before writing cancelled status. The shutdown deadline is five seconds even if remote
storage stalls. Runner-owned structured logs and status redact URL userinfo and common authorization tokens.

Headless Chromium is pinned to Playwright 1.59.1 and revision 1217 on AMD64 and ARM64. Browser archives are hash-checked
and their ELF dependencies are resolved at build time. The image provides fonts and fontconfig, the Playwright browser
cache path and `PLATFORM_UI_CHROMIUM`. Browser downloads are disabled. Update both architecture hashes and the version
contract when changing the checkout's Playwright dependency. A checkout with a different version fails acceptance.

## OpenResearch

The AgentRun image used by AGY and Codex, AnyPi, Agent Shell, OpenCode and the Hermes toolchain
ship [OpenResearch](https://github.com/alphaXiv/OpenResearch). The Linux archives share the version and
SHA-256 pins in [openresearch.json](../../nix/images/openresearch.json). Image builds disable runtime
updates and analytics. Use `orx skill` for the guide, `orx skill orx-lit-review` for the literature workflow,
`orx discover keyword "order execution" --limit 3` to search and `orx paper 1706.03762` to read a report.

`orx projects --json` lists the local store. A runner's home may disappear after the job. Keep durable
evidence in private artifact storage, verify its digest on readback and record the source revision.
Never expose the unauthenticated dashboard on a runner's network interface.

## Acceptance

Run `agentrun-acceptance --smoke` to verify executable availability, library loading in a new uv virtual environment,
certificate generation, Rust compilation and a real browser-rendered PNG. Agents image CI runs it in a fresh Pod
for runner image changes.

Run `agentrun-acceptance /workspace/lab /workspace/.agent/acceptance` for full checkout acceptance. It installs locked
workspace JavaScript dependencies, runs the real Chromium admin fixture, captures screenshots and runs the platform,
policy and qualified-schema tests. The output directory contains logs, screenshots and `result.json`. A failed check
exits nonzero and does not produce a passing result. The browser/toolchain needs no runtime downloads or repairs.

## Disposable Ofz services

`test-control.sh platform`, `test-policy.sh` and `qualify-platform.sh` use `tests/platform_fixture.py`. Each invocation
starts its own PostgreSQL 18.6 and production-pinned SpiceDB 1.56.2, temporary data directory, loopback listeners and
one-day fixture CA. PostgreSQL connections require TLS. Dispatch caches remain disabled, preserving the policy
expiration/revocation qualification. Root callers run PostgreSQL as the standard unprivileged `nobody` identity,
which is also declared in the runner image. No image-specific account is required on a normal Unix host.

The fixture terminates its process groups and deletes its directory on success, failure and normal termination.
It never reads a production DSN or changes production relationships. No Kubernetes resource permissions, Docker
daemon, privileged sidecar or host socket are required. There is no Docker fallback for these migrated callers.
Other control/identity/archive/failover modes retain their existing separate qualification environment.
