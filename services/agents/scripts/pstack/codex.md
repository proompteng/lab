## Running pstack in Codex

Use these mappings throughout the skills, playbooks and agent briefs. Follow the active user,
repository and runtime instructions for permissions, review, release and reporting.

- Resolve skill paths relative to the real directory of this file. Read a sibling skill at
  `../<name>/SKILL.md` and agent briefs at `../../agents/<name>.md`. Use `$poteto-mode` for a Codex skill invocation.
- Use the available shell for terminal commands, `rg` for search, `apply_patch` for edits and
  the available browser tools for UI checks. Track a plan in the conversation if a task list is unavailable.
- Treat Cursor Task, Project workers and named agent types as role descriptions. Delegate only when
  authorized and supported. Use `spawn_agent` with the role brief and inherit the session model by default.
  Otherwise perform the steps locally. Report any independent verification you could not perform.
- Use only models exposed by this session. Ignore Cursor model names and budgets. If present, read
  `$CODEX_HOME/pstack-models.md` (default `~/.codex/pstack-models.md`) for explicit role choices.
- For Cursor-only integrations, use an available equivalent or state what could not be verified.
  Never claim a missing check passed. In unattended runs follow the job's reporting contract.
