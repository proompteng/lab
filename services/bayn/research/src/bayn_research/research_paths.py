"""Private Bayn research paths shared by the CLI and validation."""

import json
import os
from pathlib import Path

RESEARCH_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = RESEARCH_ROOT.parents[2]
ARCHIVE_POINTER = RESEARCH_ROOT / "experiment-archive.json"
ARCHIVED_RESEARCH_PATH = Path("services/bayn/research/experiments")
EXPERIMENTS_DIR = (
    Path(os.environ.get("BAYN_RESEARCH_EXPERIMENTS_DIR", Path.home() / ".cache/bayn-research/experiments"))
    .expanduser()
    .resolve()
)


def archived_revision() -> str:
    return json.loads(ARCHIVE_POINTER.read_bytes())["sourceCommit"]


def require_private_directory(directory: Path) -> None:
    if directory.resolve().is_relative_to(REPO_ROOT):
        raise ValueError("Bayn experiment records must live outside the Git checkout")
