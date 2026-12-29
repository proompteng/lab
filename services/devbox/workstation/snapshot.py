import hashlib
import json
from pathlib import Path

from probe import inspect_codex


def hashes(root):
    return {
        str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }


if __name__ == "__main__":
    root = Path.home() / ".codex/skills/pstack"
    entry, config = inspect_codex()
    skills = sorted(
        s["name"]
        for s in entry["skills"]
        if s["enabled"] and Path(s["path"]).is_relative_to(root)
    )
    print(
        json.dumps(
            {
                "skills": skills,
                "errors": len(entry["errors"]),
                "hashes": hashes(root),
                "agents_enabled": (config["config"].get("agents") or {}).get(
                    "enabled", "default"
                ),
                "codex_mapping": (
                    root / "skills/poteto-mode/references/codex-tools.md"
                ).is_file(),
            },
            indent=2,
        )
    )
