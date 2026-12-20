#!/usr/bin/env python3
"""Check the pinned workstation installation through the active Codex CLI."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

from probe import inspect_codex
from snapshot import hashes

BASE = Path(__file__).resolve().parent
HOME = Path(os.getenv("CODEX_HOME", Path.home() / ".codex"))
ROOT = HOME / "skills/pstack"


def problems(pin, root, entry, config):
    actual = hashes(root)
    expected = pin["files"]
    for f in sorted(actual.keys() | expected.keys()):
        if actual.get(f) != expected.get(f) or (root / f).is_symlink():
            yield f"file drift: {f}"
    if entry["errors"]:
        yield f"skill load errors: {len(entry['errors'])}"
    wanted = {
        f"pstack:{Path(path).parent.name}": root / path
        for path in expected
        if path.endswith("/SKILL.md")
    }
    found = Counter()
    for s in entry["skills"]:
        if not s["enabled"]:
            continue
        name = s["name"]
        alias = "pstack:" + name.split(":")[-1]
        source = Path(s["path"])
        if alias in wanted and name != alias and source.is_file():
            canonical = wanted[alias]
            if (
                source.resolve() == canonical.resolve()
                or hashlib.sha256(source.read_bytes()).hexdigest()
                == expected[str(canonical.relative_to(root))]
                or "pstack" in source.parts
            ):
                yield f"duplicate {alias} at {source}"
        if name.startswith("pstack:"):
            found[name] += 1
            if Path(s["path"]) != wanted.get(name):
                yield f"unexpected origin: {name}"
    for name in wanted:
        if found[name] != 1:
            yield f"{name}: expected once, found {found[name]}"
    if (config["config"].get("agents") or {}).get("enabled") is not False:
        yield "Codex agent dispatch is not explicitly disabled"


def command(*cmd):
    try:
        proc = subprocess.run(
            cmd, check=False, capture_output=True, text=True, timeout=12
        )
    except (OSError, subprocess.TimeoutExpired):
        return False, ""
    return proc.returncode == 0, proc.stdout.strip()


def online():
    yield (
        "GitHub CLI authentication",
        command("gh", "auth", "status", "-h", "github.com")[0],
    )
    ok, repo = command("gh", "api", "repos/proompteng/lab", "--jq", ".full_name")
    yield "GitHub repository read", ok and repo == "proompteng/lab"
    ok, ctx = command("kubectl", "config", "current-context")
    if not ok or ctx != "galactic-lan":
        yield "Kubernetes target mismatch, skipped live read", False
    else:
        ok, _ = command(
            "kubectl",
            "--context",
            ctx,
            "-n",
            "agents",
            "--request-timeout=8s",
            "get",
            "deployment",
            "agents-shell",
            "-o",
            "name",
        )
        yield "Kubernetes agents-shell deployment read", ok
    ok, release = command(
        "curl",
        "-fsSL",
        "--max-time",
        "10",
        "https://api.github.com/repos/michael-denyer/pstack-claude/releases/latest",
    )
    if ok:
        latest = json.loads(release)["tag_name"]
        yield f"upstream release {latest}", latest == "v" + PIN["version"]
    else:
        yield "upstream release lookup", False


def main():
    arg = argparse.ArgumentParser(description=__doc__)
    arg.add_argument(
        "--online",
        action="store_true",
        help="read the lab repo, agents deployment and public upstream release",
    )
    args = arg.parse_args()
    for tool in (
        "codex",
        "git",
        "gh",
        "kubectl",
        "bun",
        "node",
        "go",
        "python3",
        "nix",
        "rg",
    ):
        print(tool, shutil.which(tool) or "not found")
    print(
        "Codex CLI login",
        "present" if command("codex", "login", "status")[0] else "unverified",
    )
    entry, config = inspect_codex()
    errors = list(problems(PIN, ROOT, entry, config))
    for err in errors[:12]:
        print("FAIL", err)
    if errors:
        print("Total failures", len(errors))
    else:
        print(
            "PASS",
            PIN["version"],
            PIN["commit"][:12],
            len(PIN["files"]),
            "files,",
            sum(p.endswith("/SKILL.md") for p in PIN["files"]),
            "unique skills, dispatch disabled",
        )
    if args.online:
        for label, ok in online():
            print("PASS" if ok else "FAIL", label)
            if not ok:
                errors.append(label)
    return bool(errors)


if __name__ == "__main__":
    PIN = json.loads((BASE / "pin.json").read_text())
    sys.exit(main())
