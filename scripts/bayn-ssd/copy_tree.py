"""Offline copy worker. Only the aggregate digest and ledger identity leave the pod."""

import hashlib
import json
import os
import stat
import subprocess
import sys
from pathlib import Path


def inventory(root, claim):
    digest = hashlib.sha256()
    proof = {"files": 0, "bytes": 0}
    for path in [root, *sorted(root.rglob("*"))]:
        name = str(path.relative_to(root))
        if name == "lost+found" and not path.is_symlink() and not any(path.iterdir()):
            continue
        info = path.lstat()
        entry = [name, info.st_mode, info.st_uid, info.st_gid]
        if stat.S_ISREG(info.st_mode):
            with path.open("rb") as stream:
                sha = hashlib.file_digest(stream, "sha256").hexdigest()
            entry.extend([info.st_size, sha])
            proof["files"] += 1
            proof["bytes"] += info.st_size
            if claim.startswith("valkey-data-rfr-bayn-valkey-") and name == "dump.rdb" and info.st_size:
                proof["rdb"] = sha
            if claim.startswith("data-ledger-") and name.endswith(".tigerbeetle"):
                if (
                    name != f"122731676035874920802382025803517750735_{claim[-1]}.tigerbeetle"
                    or not info.st_size
                ):
                    raise ValueError("incorrect ledger replica")
                proof["ledger"] = {"name": name, "sha256": sha, "bytes": info.st_size}
        elif stat.S_ISLNK(info.st_mode):
            entry.append(os.readlink(path))
        elif not stat.S_ISDIR(info.st_mode):
            raise ValueError("unsupported special file")
        digest.update(json.dumps(entry).encode() + b"\n")
    if claim.startswith("data-ledger-") and "ledger" not in proof:
        raise ValueError("missing ledger")
    if claim.startswith("valkey-data-rfr-bayn-valkey-") and "rdb" not in proof:
        raise ValueError("missing Valkey dump")
    if claim.startswith("bayn-db-") and not claim.endswith("-wal"):
        if (root / "pgdata/pg_wal").readlink() != Path("/var/lib/postgresql/wal/pg_wal"):
            raise ValueError("unexpected WAL link")
        if (root / "pgdata/postmaster.pid").exists() or not (
            root / "pgdata/global/pg_control"
        ).is_file():
            raise ValueError("cluster is running or incomplete")
    if not proof["files"] or not proof["bytes"]:
        raise ValueError("empty source")
    return {**proof, "sha256": digest.hexdigest()}


def copy(source, target, claim):
    if any(p.name != "lost+found" or p.is_symlink() or any(p.iterdir()) for p in target.iterdir()):
        raise ValueError("destination is not empty")
    before = inventory(source, claim)
    subprocess.run(
        ["cp", "-a", "--sparse=always", "--reflink=never", f"{source}/.", str(target)], check=True
    )
    subprocess.run(["sync", "-f", str(target)], check=True)
    if inventory(target, claim) != before or inventory(source, claim) != before:
        raise ValueError("source changed or destination differs")
    return before


if __name__ == "__main__":
    print(json.dumps(copy(Path("/source"), Path("/target"), sys.argv[1])))
