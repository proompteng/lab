"""Trusted operator commands. Never register these as MCP tools."""

import argparse
import json
from pathlib import Path
import re
import sys

from ledger import ARTIFACT, ID, SHA, Ledger, digest, encode, require


def project_history(registry, seed, metadata):
    records = {}
    for item in registry:
        key = item["experiment_id"]
        require(
            key not in records and re.fullmatch(ID, key),
            "Invalid or duplicate experiment ID",
        )
        uri = item.get("artifact_s3_uri") or ""
        capture = uri == "sealed" or "/captures/" in uri
        entry = {
            "project": "bayn",
            "run": key,
            "date": item["date"],
            "legacy_verdict": item["verdict"],
            "revision": item.get("revision"),
            "sources": ["research_experiments"],
            "artifacts": {},
        }
        if capture:
            entry["restricted"] = True
        else:
            entry["hypothesis"] = item["hypothesis"]
            if uri.startswith("s3://agents-artifacts/"):
                entry["artifacts"][uri] = item["artifact_sha256"]
        records[key] = entry
    for item in seed:
        key = item["experiment_id"]
        require(re.fullmatch(ID, key), "Invalid seed ID")
        entry = records.setdefault(
            key,
            {
                "project": "bayn",
                "run": key,
                "hypothesis": item["hypothesis"],
                "legacy_verdict": item["status"],
                "sources": [],
                "artifacts": {},
            },
        )
        entry["sources"].append("harness")
        if entry.get("restricted"):
            continue
        entry.update(
            {
                k: item[k]
                for k in ("parent_ids", "family", "tags", "failure_modes", "next_bets")
                if k in item
            }
        )
        for uri, sha in item["s3_artifacts"].items():
            if uri.startswith("s3://agents-artifacts/") and "/captures/" not in uri:
                require(
                    entry["artifacts"].get(uri, sha) == sha,
                    "Conflicting artifact digests",
                )
                entry["artifacts"][uri] = sha
    for entry in records.values():
        evidence = []
        for uri, sha in entry.pop("artifacts").items():
            if not (re.fullmatch(ARTIFACT, uri) and re.fullmatch(SHA, sha)):
                entry["invalid_reference"] = True
                continue
            state = metadata.get(uri, "unverified")
            require(
                state in ("listed", "mismatch", "missing", "unverified"),
                "Invalid evidence state",
            )
            evidence.append(dict(uri=uri, sha256=sha, verification=state))
        entry["artifacts"] = evidence
        entry["availability"] = (
            "sealed"
            if entry.get("restricted")
            else ("referenced" if evidence else "no reference")
        )
        yield entry


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default="/data/research.sqlite")
    cmd = parser.add_subparsers(dest="command", required=True)
    prep = cmd.add_parser("prepare")
    for key in ("registry", "seed", "metadata"):
        prep.add_argument(key, type=Path)
    load = cmd.add_parser("import-history")
    load.add_argument("checksum")
    accept = cmd.add_parser("accept")
    for key in ("project", "candidate", "reproduction", "review_uri", "review_sha256"):
        accept.add_argument(key)
    accept.add_argument("--unseen")
    accept.add_argument(
        "--verified-identities-artifacts-and-criteria",
        required=True,
        action="store_true",
    )
    accept.add_argument("--verified-frozen-unseen-split", action="store_true")
    args = parser.parse_args()
    if args.command == "prepare":
        with args.registry.open() as registry, args.seed.open() as seed:
            for item in project_history(
                map(json.loads, registry),
                map(json.loads, seed),
                json.loads(args.metadata.read_text()),
            ):
                print(encode(item))
        return
    ledger = Ledger(args.db)
    if args.command == "import-history":
        import hashlib

        raw = sys.stdin.buffer.read()
        require(
            hashlib.sha256(raw).hexdigest() == args.checksum, "Snapshot digest mismatch"
        )
        items = [json.loads(line) for line in raw.splitlines()]
        with ledger.transaction() as db:
            added = 0
            for item in items:
                require(
                    item["project"] == "bayn" and re.fullmatch(ID, item["run"]),
                    "Unknown project or run",
                )
                phase = "legacy-" + digest(item)[:16]
                added += int("recorded" in ledger.append(db, item, phase))
                require(
                    ledger.get(db, "bayn", item["run"], phase) == item,
                    "Readback mismatch",
                )
        print(
            encode({"imported": added, "checked": len(items), "sha256": args.checksum})
        )
    else:
        require(
            not args.unseen or args.verified_frozen_unseen_split,
            "Independently verify the untouched split first",
        )
        print(
            encode(
                ledger.accept(
                    args.project,
                    args.candidate,
                    args.reproduction,
                    args.unseen,
                    args.review_uri,
                    args.review_sha256,
                )
            )
        )


if __name__ == "__main__":
    main()
