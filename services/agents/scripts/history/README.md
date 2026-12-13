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

1. The Agents Kargo stage releases the `agents` and `atuin` applications together. Verify the Atuin deployment, database, private ingress and sealed
   secret. Registration stays closed. On the first deployment, use `atuin-server admin user create` inside the
   Atuin deployment for `lab-history`. Feed the shared password over standard input.
2. On the Mac, install Atuin 18.28.0 and the command client. Run the following from the repository root.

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

### Mac search

Ctrl+R requests a sync with the private Atuin server, then opens Atuin's interactive search. If a sync takes
longer than 1.5 seconds, search uses the last download and the sync can finish in the background. Enter copies
the selected command to the prompt for editing. A `# [summary]` row shows tool names only. Selecting one
leaves the prompt untouched. Ctrl+X Ctrl+R opens personal Atuin history with your normal settings.

Atuin 18.28 limits its interactive search to the user category. The client builds a disposable search database in
`~/.local/share/lab-history/native` from completed local history and the latest shared download. This index
keeps the original author names and puts the visible entries in the user category. The personal database is
attached read-only. Manage local deletions in personal Atuin. Changes made in the search index stay local to
that view and can disappear on refresh.

### Other agent hooks

Antigravity's app and CLI share `~/.gemini/config/hooks.json`. Add the following entry to that object if Atuin
does not provide native hooks. Only the `run_command` event contributes a command. The hook ignores the prompt,
transcript, output and other tools. It marks outcomes without a reported exit code as tool status.

```json
{
  "lab-history": {
    "PostToolUse": [{
      "matcher": "^run_command$",
      "hooks": [{"type": "command", "command": "\"$HOME/.local/bin/lab-history\" agent-hook", "timeout": 8}]
    }]
  }
}
```

The same `lab-history agent-hook` command accepts Cursor's `postToolUse` and `postToolUseFailure` events for
`Shell` and Gemini CLI's `AfterTool` events for `run_shell_command`. Configure it once per event in
`~/.cursor/hooks.json` and `~/.gemini/settings.json`. For search, register `lab-history mcp` as a stdio server.

## Connect a retained Tengri workspace

Tengri uses the existing Nanoagent Relay client. The guest records commands locally with Atuin and searches
the shared account through the Atuin connection in Settings. The private sync server and its account key stay
outside the guest. Relay authenticates each call with a current, proof-bound delegation. The gateway requires
the Relay workload identity and a dedicated audience on port 8081. Only the exact history path reaches that
listener. The AgentRun memory endpoint stays on 8080.

1. Release Agents, Ofz and Relay through their existing Kargo stages. In the platform workspace, assign
   `atuin.commands.read` and `atuin.commands.contribute` on `atuin/lab` directly to the person who needs access.
   Enrollment alone grants neither permission. In Tengri, open Settings → Connections → Atuin and choose
   the approved operations. Search and contribution can be revoked separately.
2. In that person's retained home, install Atuin 18.28.0 under `~/.local/bin` and ensure fzf is available. From the reviewed source with the
   Agents dependencies installed, build the client and enable the hooks.

```sh
mkdir -p "$HOME/.local/bin" "$HOME/.config/atuin"
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  services/agents/scripts/history/lab-history.ts --outfile "$HOME/.local/bin/lab-history"
install -m 600 services/agents/scripts/history/atuin-history.bash "$HOME/.config/atuin/lab-history.bash"
atuin setup --only --no-import --agent-history --agents codex --shell-history --shells bash --no-up-arrow --ctrl-r
codex mcp add lab_history_local -- "$HOME/.local/bin/lab-history" --tengri mcp
```

3. Source `~/.config/atuin/lab-history.bash` after `atuin init bash` in interactive Bash. Tengri's login shell
   reads `~/.profile`. When that file skips `~/.bashrc`, initialize Atuin and source the picker in its interactive
   Bash branch too. Open a fresh terminal and Codex session.
4. Run `git --version`, then `lab-history --tengri sync`. Search for `tengri-shell` from the Mac.
   Press Ctrl+R in Tengri to search local commands, up to 250 distinct shared commands and 250 recent summaries. Ctrl+X Ctrl+R
   selects only the local user's commands. The picker requests shared entries on demand and keeps no remote cache.

Bash prompts, the local history MCP server and grant renewals trigger publication. The client retains pending
entries in local Atuin history and saves acknowledged IDs. A disconnected workspace can still search its own
commands. The next successful sync catches up within the local search window. The local MCP tools use the
`local_` prefix. Shared searches go through Relay. If they fail, reconnect in Settings and check
`lab-history --tengri sync` for a confirmed result.

## Verify

Run `git diff --check` and then `lab-history sync`. Check the new entry with
`lab-history query search_commands 'git diff --check'`. Check the other direction by looking up a recent
agent command in Ctrl+R. On the Mac, search for `^# [summary] agentrun-google` to find summaries
from Google AgentRuns. The unfiltered command stays on its original client when that client uses local Atuin.

The shell requests a refresh at the prompt. The MCP process listens for local history changes and requests a
refresh on search. Use `lab-history status` to see counts and `lab-history sync` for an immediate refresh.
Capture is best effort. A gateway outage can leave gaps in runner history and does not fail the run.

Use `successful_commands` to rank commands with observed zero exits. Use `find_command_fix` to see a different
command that succeeded shortly after a failure in the same session and directory. Check each example against the
current checkout and permissions. A later success does not establish what fixed the failure.
