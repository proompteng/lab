# Shared shell history

The Mac and the Agents memory gateway each run an Atuin client for the `lab-history` account.
The server at `https://atuin.ide-newton.ts.net` stores encrypted records in the `atuin-db` PostgreSQL cluster.
The server and database run in the `atuin` namespace. The gateway reads its own account credentials from
`agents/atuin-shared`. Keep personal Atuin keys out of the cluster.

## What gets shared

The workstation reads completed entries in the current user's local Atuin database. The Codex, Google and AnyPi
runners submit completed shell tools with their existing projected memory tokens. The gateway verifies the active
AgentRun, assigns the source and session, validates every record and rejects writes from read-only runs.
Any run authorized to read this gateway can search shared examples across projects.

The recorder preserves a command verbatim only if it matches the grammar in
`packages/agent-contracts/src/command-history.ts`. Other entries show recognized tool names, with the arguments
removed. The recorder sends a directory label, time, duration and result. Tool outcomes stay separate from process
exit codes. It never sends stdout, stderr, prompts, hostnames or absolute paths. The searchable window covers up to
5,000 recent entries per client within 90 days. This window does not delete older encrypted records from Atuin.

## Bring up a client

1. Release the Agents application through Kargo. Verify the Atuin deployment, database, private ingress and sealed
   secret. Registration stays closed. On the first deployment, use `atuin-server admin user create` inside the
   Atuin deployment for `lab-history`. Feed the shared password over standard input.
2. On the Mac, install Atuin 18.28.0, fzf and the command client. Run the following from the repository root.

```sh
mkdir -p "$HOME/.local/bin" "$HOME/.config/atuin"
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  services/agents/scripts/history/lab-history.ts --outfile "$HOME/.local/bin/lab-history"
install -m 600 services/agents/scripts/history/atuin-history.zsh "$HOME/.config/atuin/lab-history.zsh"
codex mcp add lab_history -- "$HOME/.local/bin/lab-history" mcp
```

3. For the initial login, put the shared account's `password` and `key` in separate files under
   `~/.local/share/lab-history/credentials` with owner-only access. Run `lab-history sync` and remove those
   two files after success. The separate client keeps its own session under `~/.local/share/lab-history/client`.
4. Enable Atuin's shell and agent command hooks. Source `~/.config/atuin/lab-history.zsh` after
   `atuin init zsh`. If a plugin changes key bindings, call `lab_bind_history` after it loads.
   Open a new shell and start fresh agent sessions.

## Verify

Run `git diff --check` and then `lab-history sync`. Check the new entry with
`lab-history query search_commands 'git diff --check'`. Check the other direction by looking up a recent
agent command in Ctrl+R. Enter puts the selection into the editable buffer. Ctrl+X Ctrl+R limits the list to
your own commands. Only complete shared commands enter the picker.

The shell requests a refresh at the prompt. The MCP process listens for local history changes and requests a
refresh on search. Use `lab-history status` to see counts and `lab-history sync` for an immediate refresh.
Capture is best effort. A gateway outage can leave gaps in runner history and does not fail the run.

Use `successful_commands` to rank commands with observed zero exits. Use `find_command_fix` to see a different
command that succeeded shortly after a failure in the same session and directory. Check each example against the
current checkout and permissions. A later success does not establish what fixed the failure.
