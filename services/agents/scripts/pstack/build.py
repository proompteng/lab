"""Build Codex skills from the pinned cursor/plugins pstack directory."""

import json
import re
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).parent
SETUP = """---
name: setup-pstack
description: Configure optional pstack role models for Codex.
---

# Setup pstack

Default to inheriting the Codex session model. If the user requests role overrides, list the models
available in this session and confirm their choices. Write one `role = model` line per override to
the pstack models file. Preserve unrelated choices. Never change global Codex model settings.
"""


def adapt_skill(name: str, text: str, adapter: str) -> str:
    if name == "setup-pstack":
        text = SETUP
    header, body = text.removeprefix("---\n").split("\n---\n", 1)
    if not header.startswith(f"name: {name}\n"):
        raise ValueError(f"Unexpected skill name in {name}")
    header = re.sub(
        r"(?m)^(disable-model-invocation|icon|color):.*$", "", header
    ).strip()
    if name == "poteto-mode":
        before, rest = body.split("## Subagents\n")
        _, after = rest.split("## Writing the reply\n")
        body = (
            before
            + "## Subagents\n\nFollow the Codex delegation rules above.\n\n## Writing the reply\n"
            + after
        )
        body = body.replace(
            "`/deslop` from the `cursor-team-kit` plugin",
            "review the diff with **unslop**",
        )
        body = body.replace(
            "`control-ui` or `control-cli` from `cursor-team-kit`",
            "verify in the browser or shell",
        )
    if name in ("arena", "swarm"):
        body = re.sub(
            r"(?m)^3\. Pick the (?:runners|worker model) from .*",
            "3. Use the configured Codex role models or inherit the session model. Report any limits on diversity.",
            body,
        )
        body = re.sub(
            r"(?m)^After all Phase B candidates complete, spawn one readonly judge .*",
            "After Phase B, ask an independent read-only judge to score each candidate against the rubric "
            "and recommend a base. Disclose if a different model or independent judge is unavailable.",
            body,
        )
    if name == "poteto-help":
        before, rest = body.split("## Get set up\n")
        _, after = rest.split("## Start a task with")
        body = (
            before
            + "## Get set up\n\nUse $setup-pstack for optional role choices.\n\n## Start a task with"
            + after
        )
    return f"---\n{header}\n---\n\n{adapter}{body}"


def build(source: Path, output: Path) -> None:
    pin = json.loads((HERE / "source.json").read_text())
    manifest = json.loads((source / "plugin.json").read_text())
    skills = sorted((source / "skills").glob("*/SKILL.md"))
    if (
        manifest["version"] != pin["version"]
        or manifest["name"] != "pstack"
        or len(skills) != 60
    ):
        raise ValueError("Unexpected upstream pstack version or skill inventory")

    for folder in ("skills", "agents", "docs"):
        shutil.copytree(source / folder, output / folder)
    shutil.copy(source / "LICENSE", output)
    shutil.copy(HERE / "source.json", output)
    adapter = (HERE / "codex.md").read_text()
    names = "|".join(re.escape(path.parent.name) for path in skills)
    invocation = re.compile(rf"(?<![\w./:])/(?:{names})(?![\w/-])")

    for folder in ("skills", "agents"):
        for path in (output / folder).rglob("*.md"):
            text = path.read_text()
            if path.name == "SKILL.md":
                text = adapt_skill(path.parent.name, text, adapter)
            text = text.replace(
                "~/.cursor/rules/pstack-models.mdc", "$CODEX_HOME/pstack-models.md"
            )
            text = re.sub(r"(?m)^model: claude-.*\n", "", text)
            text = re.sub(
                r"`(?:claude-opus|claude-fable|gemini-4)-[\w-]+`",
                "`inherit-parent`",
                text,
            )
            if path.name == "poteto-agent.md":
                text = re.sub(
                    "With no path, .*? Navigate to a leaf",
                    "If no path was supplied, read ../skills/poteto-mode/SKILL.md from this brief. Navigate to a leaf",
                    text,
                )
            path.write_text(invocation.sub(lambda match: "$" + match[0][1:], text))


if __name__ == "__main__":
    build(Path(sys.argv[1]), Path(sys.argv[2]))
