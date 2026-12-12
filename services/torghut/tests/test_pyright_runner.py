from __future__ import annotations

import re
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = SERVICE_ROOT.parents[1]


def test_run_pyright_script_covers_all_torghut_pyright_configs() -> None:
    script = SERVICE_ROOT / "scripts" / "run_pyright.sh"
    assert script.is_file()
    assert script.stat().st_mode & 0o111, "run_pyright.sh must be executable"

    ci_workflow = (REPO_ROOT / ".github" / "workflows" / "torghut-ci.yml").read_text(
        encoding="utf-8"
    )
    ci_configs = sorted(
        set(re.findall(r"pyright --project (pyrightconfig[^\s]+)", ci_workflow))
    )
    disk_configs = sorted(
        path.name for path in SERVICE_ROOT.glob("pyrightconfig*.json")
    )

    assert disk_configs, "expected pyrightconfig*.json files in services/torghut"
    assert ci_configs == disk_configs, (
        f"torghut-ci.yml pyright configs {ci_configs} drifted from on-disk configs {disk_configs}"
    )

    body = script.read_text(encoding="utf-8")
    assert "pyrightconfig*.json" in body
    assert "uv run --frozen pyright --project" in body
