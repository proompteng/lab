"""Local, byte-pinned reproduction only. All inputs and outputs live outside the checkout."""

import argparse
import json
import os
from pathlib import Path

from .gepa import freeze
from .questions import wire
from .replay import bind_cache, replay_cache
from .retained import export_decisions, export_projections, verify
from .study import study

ONTOLOGY = "a32e6a4f2bf831f6be967e59d66f92ba2eeddc3f6b53abd8df09b097e038817b"
AUDIT = "6c289d3eab3f5a3edd3061490b18103366213537b691bfa4396070da21e057c5"
PROJECTION = "65bc5a59b29102c2f24a56c360859e175f87f00a80626ac886d12c80cbbdc3f9"
PRINTS = "8f5583b8e0a1bba41026cfb7b339d3d43275e1e90b5fd9a9bc63c210ca319df8"
EDITOR = "a5bd86c5da30da798f020e509fc2366d8bfe111c7559b8cf640a6537153067fb"


def _read(path: Path, digest: str) -> dict:
    verify(path, digest)
    return json.loads(path.read_bytes())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    export = commands.add_parser("export")
    export.add_argument("native", type=Path)
    export.add_argument("bundle", type=Path)
    export.add_argument("ontology", type=Path)
    export.add_argument("output", type=Path)
    evaluate = commands.add_parser("study")
    evaluate.add_argument("bundle", type=Path)
    evaluate.add_argument("contributions", type=Path)
    evaluate.add_argument("audit", type=Path)
    evaluate.add_argument("projection", type=Path)
    evaluate.add_argument("prints", type=Path)
    evaluate.add_argument("output", type=Path)
    evaluate.add_argument("--cache", type=Path)
    evaluate.add_argument("--cache-sha256")
    cache = commands.add_parser("bind-cache")
    cache.add_argument("requests", type=Path)
    cache.add_argument("requests_sha256")
    cache.add_argument("receipts", type=Path)
    cache.add_argument("receipts_sha256")
    cache.add_argument("output", type=Path)
    native = commands.add_parser("freeze-gepa")
    native.add_argument("editor", type=Path)
    native.add_argument("blocks", type=Path)
    native.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    if args.action == "export":
        args.output.mkdir()
        export_decisions(args.native, args.output / "decisions.ndjson")
        export_projections(args.bundle, args.ontology, ONTOLOGY, args.output / "projections.ndjson")
    elif args.action == "bind-cache":
        verify(args.requests, args.requests_sha256)
        verify(args.receipts, args.receipts_sha256)
        bind_cache(args.requests, args.receipts, args.output)
    elif args.action == "freeze-gepa":
        manifest = freeze(_read(args.editor, EDITOR), json.loads(args.blocks.read_bytes()))
        with args.output.open("x") as out:
            out.write(wire(manifest) + "\n")
    else:
        if bool(args.cache) != bool(args.cache_sha256):
            parser.error("Provide both --cache and --cache-sha256 for offline bank replay")
        answer = None
        if args.cache:
            verify(args.cache, args.cache_sha256)
            answer = replay_cache(args.cache)
        verify(args.prints, PRINTS)
        args.output.mkdir()
        report = study(
            args.bundle,
            args.contributions,
            _read(args.audit, AUDIT),
            _read(args.projection, PROJECTION),
            json.loads(args.prints.read_bytes()),
            args.output,
            answer,
        )
        report["sources"] = {
            "audit": AUDIT,
            "projection": PROJECTION,
            "ontology": ONTOLOGY,
            "firstPrints": PRINTS,
            "cache": args.cache_sha256,
        }
        (args.output / "study.json").write_text(wire(report) + "\n")


if __name__ == "__main__":
    main()
