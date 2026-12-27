"""Bayn research playground commands."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path


def _pack_options(parser: argparse.ArgumentParser, *, explicit: bool = True) -> None:
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--synthetic", action="store_true", help="use the deterministic smoke fixture")
    if explicit:
        group.add_argument("--pack", type=Path, help="verified object directory named by its SHA-256")
    parser.add_argument("--cache-dir", type=Path, help="writable cache (default BAYN_RESEARCH_CACHE_DIR)")


def _pack(args):
    from bayn_research.playground.dev_pack import build_pack, cache_dir, open_pack

    if path := getattr(args, "pack", None):
        return open_pack(path.resolve(), path.resolve().name)
    shared = os.environ.get("BAYN_RESEARCH_SHARED_CACHE_DIR")
    return build_pack(args.cache_dir or cache_dir(), synthetic=args.synthetic, shared=Path(shared) if shared else None)


def _write_json(item: dict, output: Path | None = None) -> None:
    text = json.dumps(item, indent=2, allow_nan=False) + "\n"
    if output is None:
        sys.stdout.write(text)
    else:
        with output.open("x", encoding="utf-8") as handle:
            handle.write(text)


def _load_strategy(file: Path) -> tuple[dict, str]:
    # Compile the bytes we hash, not a potentially stale bytecode cache.
    source = file.read_bytes()
    scope = {"__name__": "bayn_playground_strategy", "__file__": str(file)}
    exec(compile(source, str(file), "exec"), scope)
    trials = scope.get("TRIALS")
    if (
        not isinstance(trials, dict)
        or not trials
        or not all(isinstance(key, str) and key.strip() and callable(fn) for key, fn in trials.items())
    ):
        raise ValueError("strategy must export a nonempty TRIALS = {'name': builder} mapping")
    return trials, hashlib.sha256(source).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(prog="bayn-playground", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    context_parser = commands.add_parser("context", help="read baselines, gates and falsified families")
    context_parser.add_argument("--format", choices=("json", "markdown"), default="markdown")
    context_parser.add_argument("--limit", type=int, default=6)

    pack_parser = commands.add_parser("dev-pack", help="build or reuse a verified development dataset")
    _pack_options(pack_parser, explicit=False)

    colab = commands.add_parser("colab-kit", help="run a verified dev payload with scoped GPU lifecycle")
    _pack_options(colab)
    colab.add_argument("--program", type=Path, help="Python source defining run(daily, device); never embed data")
    colab.add_argument(
        "--accelerator",
        default="L4",
        help="exact device, or auto for eligible H100, G4, A100, L4, then T4 (high-memory shapes preferred)",
    )
    colab.add_argument("--lease-minutes", type=int, help="runtime lease, 1..60 minutes (default 30)")
    colab.add_argument(
        "--chunk-bytes", type=int, help="raw bytes per chunk (default 180 KiB; larger needs a 4 MiB gateway)"
    )
    colab.add_argument(
        "--chunk-pause-every", type=int, help="pause after this many chunks in long transfers (default 6)"
    )
    colab.add_argument("--chunk-pause-seconds", type=int, help="seconds per pause, 0 disables pacing (default 10)")
    colab.add_argument(
        "--extra-npz",
        type=Path,
        help="dev-only NPZ, up to 64 MiB: ISO dates and session-major numeric tensors exposed as daily['extra']",
    )
    colab.add_argument("--repetitions", type=int, default=3)
    colab.add_argument("--output", type=Path, help="write the receipt to a new file")
    colab.add_argument("--emit", type=Path, help="emit launcher and chunks for manual MCP, without creating a runtime")

    eval_parser = commands.add_parser("evaluate", help="evaluate a candidate grid and emit a dev receipt")
    _pack_options(eval_parser)
    eval_parser.add_argument("--strategy", type=Path, help="Python source exporting TRIALS")
    eval_parser.add_argument("--selected", default="momentum")
    eval_parser.add_argument("--weights", type=Path, help="verify the selected builder reproduces this weights NPZ")
    eval_parser.add_argument(
        "--symbols", nargs="+", help="evaluate only these pack equity or ETF columns, in this order"
    )
    eval_parser.add_argument("--phase-period", type=int)
    eval_parser.add_argument("--cpcv-test-groups", type=int, choices=(2, 3), default=2)
    eval_parser.add_argument(
        "--defer-unquoted", action="store_true", help="defer an entire rebalance across quote gaps"
    )
    eval_parser.add_argument("--experiment-id")
    eval_parser.add_argument("--hypothesis")
    eval_parser.add_argument("--output", type=Path)
    eval_parser.add_argument(
        "--formal-input",
        type=Path,
        nargs=2,
        metavar=("BIRTH", "OUTPUT"),
        help="combine a manifest and trial count with measured daily returns and turnover for formal-eval",
    )

    formal = commands.add_parser("formal-eval", help="score dated returns and turnover in TypeScript")
    formal.add_argument("input", type=Path, help="private JSON with the birth manifest, calendar, and aligned returns")
    formal.add_argument("--output", type=Path, help="write the exact TypeScript evaluation JSON to a new file")

    store = commands.add_parser("store", help="record an archive evaluation receipt in the research audit database")
    store.add_argument("receipt", type=Path)
    store.add_argument("--artifact-uri", required=True)

    args = parser.parse_args()
    try:
        _run(args)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"bayn-playground: {exc}\n")


def _run(args: argparse.Namespace) -> None:
    if args.command == "context":
        from bayn_research.playground.context import context, markdown

        result = context(args.limit)
        if args.format == "markdown":
            print(markdown(result))
        else:
            _write_json(result)
    elif args.command == "dev-pack":
        pack = _pack(args)
        _write_json({"path": str(pack.path.resolve()), "sha256": pack.sha256, **pack.manifest})
    elif args.command == "colab-kit":
        from bayn_research.playground.colab_runner import (
            DEFAULT_LEASE_MINUTES,
            emit_payload,
            payload_for,
            run_on_bridge,
        )

        pack = _pack(args)
        program = args.program.read_text(encoding="utf-8") if args.program is not None else None
        transfer = {
            name: value
            for name in ("chunk_bytes", "chunk_pause_every", "chunk_pause_seconds")
            if (value := getattr(args, name)) is not None
        }
        payload = payload_for(pack, program, repetitions=args.repetitions, extra_npz=args.extra_npz, **transfer)
        if args.emit:
            _write_json(emit_payload(payload, args.emit), args.output)
        else:
            lease = DEFAULT_LEASE_MINUTES if args.lease_minutes is None else args.lease_minutes
            _write_json(
                asyncio.run(run_on_bridge(payload, accelerator=args.accelerator, lease_minutes=lease)), args.output
            )
    elif args.command == "evaluate":
        import numpy as np

        from bayn_research.playground import demo
        from bayn_research.playground.dev_pack import ROOT
        from bayn_research.playground.evaluate import evaluate

        pack = _pack(args)
        if pack.manifest["kind"] != "synthetic" and not (args.strategy and args.experiment_id and args.hypothesis):
            raise ValueError("archive evaluation requires --strategy, --experiment-id and --hypothesis")
        trials, strategy_hash = _load_strategy(args.strategy or Path(demo.__file__))
        revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        expected = None
        if args.weights:
            with np.load(args.weights, allow_pickle=False) as weights:
                if set(weights.files) != {"weights", "rebalance_mask"}:
                    raise ValueError("weights NPZ must contain weights and rebalance_mask")
                expected = weights["weights"], weights["rebalance_mask"]
        formal = None
        if args.formal_input:
            birth, destination = args.formal_input
            formal = json.loads(birth.read_bytes())
            if not isinstance(formal, dict) or destination == args.output:
                raise ValueError("provide a birth object and a separate formal input file")
        report = evaluate(
            pack,
            trials,
            selected=args.selected,
            experiment_id=args.experiment_id or "SMOKE",
            hypothesis=args.hypothesis or "Synthetic smoke; not an alpha study.",
            git_commit=revision,
            strategy_sha256=strategy_hash,
            expected=expected,
            symbols=tuple(args.symbols) if args.symbols else None,
            phase_period=args.phase_period,
            cpcv_test_groups=args.cpcv_test_groups,
            defer_unquoted=args.defer_unquoted,
            formal=formal,
        )
        if args.formal_input:
            _write_json(report.pop("formal_input"), destination)
            report["formal_input_sha256"] = hashlib.sha256(destination.read_bytes()).hexdigest()
        _write_json(report, args.output)
    elif args.command == "formal-eval":
        from bayn_research.playground.formal_gate import formal_evaluate

        evaluation = formal_evaluate(args.input)
        if args.output is None:
            sys.stdout.buffer.write(evaluation)
        else:
            with args.output.open("xb") as handle:
                handle.write(evaluation)
    else:
        from psycopg import Error as DatabaseError

        from bayn_research.experiments.store import resolve_database_url
        from bayn_research.playground.store import store_receipt

        url = resolve_database_url()
        if url is None:
            raise ValueError("configure BAYN_RESEARCH_DATABASE_URL with the approved research writer")
        try:
            _write_json(store_receipt(args.receipt, args.artifact_uri, url))
        except DatabaseError as exc:
            raise RuntimeError(
                f"audit write failed ({exc.sqlstate or 'connection'}); check access and table schema"
            ) from None


if __name__ == "__main__":
    main()
