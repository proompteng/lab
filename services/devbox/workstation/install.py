#!/usr/bin/env python3
"""Restore the workstation tools without copying identity, credentials or run data."""

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from snapshot import hashes

HERE = Path(__file__).resolve().parent
PORT = "e7a33843782be4657b28b1207c24a51cb722d96e"
CURSOR = "6e5454d3122958dd6a90e7299668a37cf2440ec3"
COMMANDS = {
    "pstack-doctor": "doctor.py",
    "pstack-eval": "practice.py",
    "agents-trajectories": "trajectories.py",
}


def fetch(folder, repo, commit, digest):
    archive = folder / "source.tar.gz"
    subprocess.run(
        [
            "curl",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--retry",
            "3",
            f"https://codeload.github.com/{repo}/tar.gz/{commit}",
            "-o",
            archive,
        ],
        check=True,
    )
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Archive integrity check failed for {repo}")
    return archive


def bundle(folder):
    port = fetch(
        folder,
        "michael-denyer/pstack-claude",
        PORT,
        "0ac9bbd31e5b14784bf7e9086ceeb40d9eec9dc53e8dcf898ca252d0f25e1a75",
    )
    subprocess.run(
        [
            "tar",
            "xzf",
            port,
            "--strip-components=2",
            "--exclude=*/pstack/grok",
            f"pstack-claude-{PORT}/plugins/pstack",
        ],
        cwd=folder,
        check=True,
    )
    # Preserve the four existing Cursor-only skills without loading a second router.
    cursor = fetch(
        folder,
        "cursor/plugins",
        CURSOR,
        "9437927b401548012b2caf1bec76c34a281e10e92345c73e12dbd357c3bf79c8",
    )
    subprocess.run(
        [
            "tar",
            "xzf",
            cursor,
            "--strip-components=1",
            f"plugins-{CURSOR}/pstack/skills/make-bot-ui",
            f"plugins-{CURSOR}/pstack/automations/benny",
        ],
        cwd=folder,
        check=True,
    )
    return folder / "pstack"


def install(home):
    codex = home / ".codex"
    root = codex / "skills/pstack"
    data = home / ".local/share/pstack/p0"
    commands = home / ".local/bin"
    for directory in (root.parent, data, commands):
        directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        folder = Path(tmp)
        staged = bundle(folder)
        files = hashes(staged)
        if root.exists():
            if hashes(root) != files:
                raise ValueError(
                    f"Existing skills differ from the pinned bundle at {root}. Back them up before restoring."
                )
        else:
            staged.rename(root)
        pin = {
            "version": "1.0.0",
            "repository": "michael-denyer/pstack-claude",
            "commit": PORT,
            "preserved": f"cursor/plugins@{CURSOR}",
            "files": files,
        }
        (folder / "pin.json").write_text(json.dumps(pin, indent=2) + "\n")
        (folder / "pin.json").replace(data / "pin.json")
        for name in (*COMMANDS.values(), "checks.py", "probe.py", "snapshot.py"):
            source = HERE
            if name in ("practice.py", "trajectories.py"):
                source = HERE.parents[1] / "agents/scripts"
            shutil.copyfile(source / name, folder / name)
            (folder / name).chmod(0o755)
            (folder / name).replace(data / name)
        for name, source in COMMANDS.items():
            target = commands / name
            if target.is_symlink() and target.resolve() == data / source:
                continue
            target.symlink_to(os.path.relpath(data / source, commands))
    if not (codex / "AGENTS.md").exists():
        shutil.copyfile(HERE / "agreement.md", codex / "AGENTS.md")
    if not (codex / "config.toml").exists():
        (codex / "config.toml").write_text("[agents]\nenabled = false\n")


if __name__ == "__main__":
    os.umask(0o077)
    install(Path.home())
