"""Command line for flat-overnight intraday research. All paths are relative to the current directory."""

from __future__ import annotations

import argparse
import asyncio
import json
import zipfile
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from .colab_intraday import CHUNK_BYTES, run_colab
from .dataset import load_dataset, verified_file

if TYPE_CHECKING:
    from .gates import Evaluation


def _report(result: Evaluation) -> dict:
    return {
        **result.summary(),
        "dates": result.dates,
        "daily_turnover": result.daily_turnover.tolist(),
        "returns": {bp: values.tolist() for bp, values in result.net_returns.items()},
    }


def _run(args: argparse.Namespace) -> dict:
    if args.command == "run-colab":
        return asyncio.run(
            run_colab(
                args.script,
                args.npz,
                argv=args.arg,
                accelerator=args.accelerator,
                chunk_bytes=args.chunk_kib * 1024,
                lease_minutes=args.lease_minutes,
                fetch=[(name, Path(path)) for name, path in args.fetch],
            )
        )

    if args.command == "eval-fills":
        from .fills import evaluate_fills

        with verified_file(args.dataset, args.sha256) as (stream, digest):
            data = np.load(stream, allow_pickle=False)
            if not isinstance(data, np.lib.npyio.NpzFile):
                raise ValueError("expected a fill tape in NPZ format")
            with data as tape:
                result = evaluate_fills(
                    digest,
                    dates=tape["dates"],
                    symbols=tape["symbols"],
                    session_minutes=tape["session_minutes"],
                    day=tape["day"],
                    symbol=tape["symbol"],
                    minute=tape["minute"],
                    price=tape["price"],
                    shares=tape["shares"],
                    device=args.device,
                )
        return _report(result)

    panel = load_dataset(args.dataset, args.sha256, device=args.device, dev_end=args.dev_end)
    if args.command == "validate-dataset":
        return {
            "sha256": panel.sha256,
            "start": panel.dates[0],
            "end": panel.dates[-1],
            "shape": list(panel.ohlcvw.shape),
            "short_sessions": int((panel.max_bars < panel.open.size(-1)).sum()),
            "device": str(panel.open.device),
        }

    from .gates import evaluate

    weights = np.load(args.weights, allow_pickle=False)
    if isinstance(weights, np.lib.npyio.NpzFile):
        with weights as archive:
            weights = archive["weights"]
    return _report(evaluate(panel, weights))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("validate-dataset", "eval-local", "eval-fills"):
        local = commands.add_parser(name)
        local.add_argument("dataset", help="compact .npz path or pinned s3://bucket/key")
        local.add_argument("--sha256", required=name == "eval-fills", help="expected dataset SHA-256 (required for S3)")
        local.add_argument("--device", default="cpu", help="PyTorch device, e.g. cpu or cuda:0")
        if name != "eval-fills":
            local.add_argument("--dev-end", help="require all input sessions after this YYYY-MM-DD")
        if name == "eval-local":
            local.add_argument("weights", type=Path, help="(T,N,B) weights.npy or an NPZ with key weights")

    remote = commands.add_parser("run-colab")
    remote.add_argument("script", type=Path, help="standalone Python study")
    remote.add_argument("--npz", nargs=2, action="append", required=True, metavar=("PATH_OR_S3_URI", "SHA256"))
    remote.add_argument("--arg", action="append", help="override default NPZ basename argv; repeat for each argument")
    remote.add_argument("--fetch", nargs=2, action="append", default=[], metavar=("REMOTE_NAME", "LOCAL_PATH"))
    remote.add_argument(
        "--accelerator",
        choices=("L4", "T4", "auto"),
        default="L4",
        help="L4 then T4, T4 only, or all eligible GPUs",
    )
    remote.add_argument("--chunk-kib", type=int, default=CHUNK_BYTES // 1024)
    remote.add_argument("--lease-minutes", type=int, default=60)
    args = parser.parse_args()
    try:
        print(json.dumps(_run(args), allow_nan=False, sort_keys=True))
    except (ValueError, KeyError, OSError, RuntimeError, zipfile.BadZipFile) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
