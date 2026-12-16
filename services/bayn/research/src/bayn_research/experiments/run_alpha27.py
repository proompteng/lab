"""Prepare, run and score the ALPHA-27 development experiment."""

from __future__ import annotations

import argparse
import asyncio
import base64
import gzip
import hashlib
import io
import json
import subprocess
import zipfile
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import torch

from bayn_research.data.etf_regime import DEV_END, ETFS, INTRADAY, SECTORS, SESSIONS, load_tensor
from bayn_research.experiments.discovery import opening_paths
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.models import etf_regime_loggrowth_gpu as model
from bayn_research.playground.colab_runner import (
    MAX_ARCHIVE_BYTES,
    MAX_CHUNK_BYTES,
    ColabFailure,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.context import PROMOTION_GATES
from bayn_research.playground.dev_pack import ROOT, load_daily, open_pack, sha256_file
from bayn_research.validation.portfolio import OpeningReplay


def pack_intraday(path: Path, dates: np.ndarray) -> np.ndarray:
    cols = ["symbol", "timestamp", "open", "close"]
    table = pq.read_table(path, columns=cols, filters=[("symbol", "in", list(INTRADAY))])
    stamps = pc.strptime(pc.utf8_slice_codeunits(table["timestamp"], 0, 19), "%Y-%m-%dT%H:%M:%S", "s").to_numpy()
    days = np.asarray(dates, dtype="datetime64[D]")
    session = np.searchsorted(days, stamps.astype("datetime64[D]"))
    if (session >= len(days)).any() or (days[session] != stamps.astype("datetime64[D]")).any():
        raise ValueError("intraday timestamp outside the registered development calendar")
    eastern = ZoneInfo("America/New_York")
    opens = np.asarray(
        [
            int(datetime.combine(date.fromisoformat(day), datetime.min.time(), eastern).timestamp()) + 34200
            for day in dates
        ]
    )
    elapsed = stamps.astype(np.int64) - opens[session]
    slot = elapsed // 300
    symbol = pc.index_in(table["symbol"], value_set=pa.array(INTRADAY)).to_numpy()
    if (slot < 0).any() or (slot >= 78).any() or (elapsed % 300 != 0).any() or (symbol < 0).any():
        raise ValueError("unexpected RTH slot or ETF")
    shape = (len(dates), len(INTRADAY), 78)
    index = np.ravel_multi_index((session, symbol, slot), shape)
    if len(np.unique(index)) != len(index):
        raise ValueError("duplicate ETF/session/slot")
    bar_open, bar_close = (table[name].to_numpy() for name in ("open", "close"))
    if not np.isfinite(bar_open).all() or not np.isfinite(bar_close).all() or min(bar_open.min(), bar_close.min()) <= 0:
        raise ValueError("invalid intraday marks")
    close = np.full(shape, np.nan)
    close[session, symbol, slot] = bar_close
    first_open = np.full(shape[:2], np.nan)
    first = slot == 0
    first_open[session[first], symbol[first]] = bar_open[first]
    previous = np.concatenate((first_open[..., None], close[..., :-1]), axis=-1)
    return np.log(close / previous)


def prepare(pack_path: Path, output: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-27 only admits the registered archive")
    daily = load_daily(pack)
    dates = daily["equity_dates"]
    etfs = daily["equity_symbols"][~daily["stock_mask"]]
    if tuple(etfs) != ETFS or not set(INTRADAY) <= set(pack.manifest["coverage"]["intraday_5m_rth"]["symbols"]):
        raise ValueError("registered ETF coverage changed")
    bars = np.ascontiguousarray(daily["equity_bars"][:, ~daily["stock_mask"]])
    intraday = pack_intraday(pack.path / "intraday.parquet", dates)
    with output.open("xb") as stream:
        np.savez_compressed(
            stream,
            dates=dates,
            bars=bars,
            symbols=etfs,
            baseline=daily["baseline"],
            intraday=intraday,
            intraday_symbols=np.asarray(INTRADAY),
        )
    load_tensor(output)
    return {
        "pack_sha256": pack.sha256,
        "tensor_sha256": sha256_file(output),
        "sessions": len(dates),
        "max_date": str(dates[-1]),
        "intraday_return_counts": dict(zip(INTRADAY, np.isfinite(intraday).sum((0, 2)).tolist(), strict=True)),
        "median_daily_dollar_volume_proxy": dict(
            zip(ETFS, np.nanmedian(bars[..., 3] * bars[..., 4], axis=0).tolist(), strict=True)
        ),
    }


def _payload(input_path: Path) -> tuple[Payload, str]:
    tensor = input_path.read_bytes()
    load_tensor(io.BytesIO(tensor))
    src = ROOT / "src"
    paths = (
        "data/etf_regime.py",
        "kernels/etf_regime_ops.py",
        "models/etf_regime_loggrowth_gpu.py",
        "validation/cpcv.py",
        "validation/portfolio.py",
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as bundle:
        bundle.writestr(zipfile.ZipInfo("bayn_research/__init__.py"), b"")
        bundle.writestr(zipfile.ZipInfo("alpha27.npz"), tensor)
        for path in paths:
            name = "bayn_research/" + path
            bundle.writestr(zipfile.ZipInfo(name), (src / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    raw = buf.getvalue()
    if len(raw) > MAX_ARCHIVE_BYTES:
        raise ValueError("ALPHA-27 payload exceeds the Colab transfer bound")
    return Payload(raw, hashlib.sha256(raw).hexdigest(), DEV_END, 1), hashlib.sha256(tensor).hexdigest()


async def colab(input_path: Path, output: Path, *, accelerators: tuple[str, ...] = ("L4", "T4")) -> dict:
    if output.exists():
        raise ValueError("ALPHA-27 requires a new sweep path")
    payload, tensor_sha256 = _payload(input_path)
    attempts: dict[str, list[str]] = {}

    async def workload(execute) -> dict:
        for chunk in payload.chunks(chunk_bytes=MAX_CHUNK_BYTES):
            await execute(chunk)
        result = await execute(f"""
import base64, gzip, hashlib, io, json, sys, tempfile, traceback, zipfile
from pathlib import Path
try:
    transfer = Path({payload.remote_path!r}).read_bytes()
    if hashlib.sha256(transfer).hexdigest() != {payload.sha256!r}:
        raise ValueError("ALPHA-27 payload mismatch")
    with tempfile.TemporaryDirectory() as work:
        with zipfile.ZipFile(io.BytesIO(transfer)) as archive:
            archive.extractall(work)
        sys.path.insert(0, work)
        from bayn_research.data.etf_regime import load_tensor
        from bayn_research.models.etf_regime_loggrowth_gpu import develop
        observed = develop(load_tensor(Path(work) / "alpha27.npz"))
    packed = gzip.compress(json.dumps(observed, allow_nan=False, sort_keys=True).encode(), mtime=0)
    print(json.dumps({{"bytes": len(packed), "sha256": hashlib.sha256(packed).hexdigest()}}))
except Exception:
    print(json.dumps({{"failure": traceback.format_exc(limit=8)}}))
""")
        meta = json.loads(result["stdout"].strip().splitlines()[-1])
        if "failure" in meta:
            raise ColabFailure("colab_alpha27_failed", meta["failure"])
        if not 0 < meta["bytes"] <= 2 * 1024 * 1024:
            raise ColabFailure("colab_alpha27_invalid_sweep_size")
        returned = bytearray()
        for offset in range(0, meta["bytes"], 9000):
            piece = await execute(f"print(base64.b64encode(packed[{offset}:{offset + 9000}]).decode())")
            returned.extend(base64.b64decode(piece["stdout"].strip(), validate=True))
        if len(returned) != meta["bytes"] or hashlib.sha256(returned).hexdigest() != meta["sha256"]:
            raise ColabFailure("colab_alpha27_sweep_digest_mismatch")
        results = json.loads(gzip.decompress(returned))
        if results["max_date"] != DEV_END or results["sessions"] != SESSIONS:
            raise ColabFailure("colab_alpha27_calendar_mismatch")
        return results

    for gpu in accelerators:
        try:
            try:
                result = await run_workload_on_bridge(workload, accelerator=gpu)
            except ColabFailure as failure:
                if gpu != "L4" or failure.code != "colab_runtime_limit_reached":
                    raise
                attempts[gpu] = [str(failure)]
                # Let the gateway reconcile unobserved reservations before the L4 retry.
                await asyncio.sleep(65)
                result = await run_workload_on_bridge(workload, accelerator=gpu)
        except ColabFailure as failure:
            if failure.code not in {
                "colab_capacity_rejected",
                "colab_accelerator_unavailable",
                "colab_runtime_limit_reached",
                "FAILED_PRECONDITION",
                "RESOURCE_EXHAUSTED",
            }:
                raise
            attempts.setdefault(gpu, []).append(str(failure))
        else:
            if gpu not in result["device"]:
                raise ColabFailure("colab_alpha27_unexpected_gpu", result["device"])
            result.update(
                accelerator=gpu,
                fallback_attempts=attempts,
                payload_sha256=payload.sha256,
                tensor_sha256=tensor_sha256,
            )
            with output.open("xb") as stream:
                stream.write(gzip.compress(canonical_json_dumps(result).encode(), mtime=0))
            return {
                key: result[key]
                for key in (
                    "device",
                    "max_date",
                    "fit_seconds_including_features",
                    "sweep_seconds",
                    "runtimes_after_cleanup",
                    "fallback_attempts",
                )
            }
    raise ColabFailure("colab_alpha27_no_gpu", str(attempts))


def checkpoint_trials(input_path: Path, checkpoint_path: Path) -> dict:
    """Rebuild learned mixtures deterministically per evaluation input and verify unperturbed checkpoint parity."""
    data = load_tensor(input_path)
    with gzip.open(checkpoint_path, "rt", encoding="utf-8") as stream:
        receipt = json.load(stream)
    if receipt["tensor_sha256"] != sha256_file(input_path):
        raise ValueError("GPU sweep does not bind the development tensor")
    fits, starts = model.training_worlds(len(data.dates))
    world = {mask.tobytes(): i for i, mask in enumerate(fits)}
    fit_weights = {key: torch.as_tensor(receipt["checkpoints"][key], dtype=torch.float64) for key in model.LEARNED}
    for key, weights in fit_weights.items():
        if (
            weights.shape != (len(fits), len(starts), len(model.ARMS))
            or not weights.isfinite().all()
            or (weights < 0).any()
            or (weights.sum(-1) - 1).abs().amax() >= 1e-12
            or weights[..., [i for i in range(len(model.ARMS)) if i not in model.LEARNED[key][0]]].count_nonzero()
        ):
            raise ValueError(f"invalid {key} checkpoint")
    controls = model.intraday_controls(torch.from_numpy(data.intraday), fused=False)
    unperturbed_bars = data.bars.tobytes()

    @lru_cache(maxsize=2)
    def build_arms(close_bytes):
        close = np.frombuffer(close_bytes, np.float64).reshape(data.bars.shape[:2]).copy()
        return model.signal_arms(torch.from_numpy(close), controls)

    @lru_cache(maxsize=4)
    def rebuild_mix(key: str, bars_bytes: bytes, train_bytes: bytes) -> torch.Tensor:
        arr = np.frombuffer(bars_bytes, np.float64).reshape(data.bars.shape).copy()
        mask = np.frombuffer(train_bytes, dtype=bool).reshape((len(data.dates),)).copy()
        arms = build_arms(arr[..., 3].tobytes())
        tape = model.weekly_tape(data.dates, arr, "cpu")
        shy = arr[:, ETFS.index("SHY"), 3]
        labels = torch.from_numpy(np.column_stack((np.r_[0.0, shy[1:] / shy[:-1] - 1], data.baseline)))
        rebuilt = model.fit_mixtures(tape, arms, labels, mask[None, :], starts, key)[0]
        if bars_bytes == unperturbed_bars and not torch.allclose(
            rebuilt, fit_weights[key][world[train_bytes]], rtol=1e-6, atol=1e-6
        ):
            raise ValueError(f"unperturbed {key} rebuild diverged from saved checkpoint")
        return rebuilt

    def builder(key):
        def build(dates, symbols, bars, train):
            if tuple(symbols) != ETFS or not np.array_equal(dates, data.dates) or train.tobytes() not in world:
                raise ValueError("unregistered ALPHA-27 evaluation calendar, universe or training mask")
            bars_f64 = np.ascontiguousarray(bars, dtype=np.float64)
            arms = build_arms(bars_f64[..., 3].tobytes())
            if key in model.ARMS:
                weights = arms[:, model.ARMS.index(key)]
            else:
                mix = rebuild_mix(key, bars_f64.tobytes(), np.ascontiguousarray(train, dtype=bool).tobytes())
                weights = model.targets(arms, mix)
            return weights.numpy(), model.review_mask(len(dates))

        return build

    return {key: builder(key) for key in model.TRIAL_IDS}


def recursive(input_path: Path, checkpoint: Path, cohort_path: Path, registry: Path, work: Path) -> dict:
    data = load_tensor(input_path)
    trials = checkpoint_trials(input_path, checkpoint)
    tape = OpeningReplay(data.dates, data.bars)
    paths = {}
    for key, build in trials.items():
        aims, mask = build(data.dates, ETFS, data.bars, np.ones(len(data.dates), dtype=bool))
        # The recursive evaluator adds its own slippage and impact, so deduct borrow here but no per-side fee.
        paths[key] = tape.run(aims, (0,), annual_borrow=model.BORROW, long_only=None, rebalance_mask=mask)
    registered = json.loads(cohort_path.read_text())
    cohort = registered["cohort"]
    if set(cohort["memberIds"]) != set(paths):
        raise ValueError("registered cohort is not the complete ALPHA-27 grid")
    snapshot = json.loads(registry.read_text())
    [record] = [r for r in snapshot["records"] if r["cohort"]["cohortId"] == cohort["cohortId"]]
    born_at = datetime.fromisoformat(registered["committedAt"]) + timedelta(seconds=1)
    baseline = data.baseline
    adv = np.nanmedian(data.bars[..., 3] * data.bars[..., 4], axis=0)
    command = ["bun", str(ROOT.parent / "tools" / "run-recursive-discovery.ts")]
    results = {}
    family = [paths[key] for key in cohort["memberIds"]]
    for i, key in enumerate(cohort["memberIds"]):
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": key,
            "cohortId": cohort["cohortId"],
            "cohortDigest": record["cohortDigest"],
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "generation": 1,
            "family": "volatility-managed-trend",
            "universe": SECTORS if key.startswith("sector") else ETFS,
            "parameters": {
                "lookbackSessions": model.LOOKBACK,
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": round(model.DEAD_BAND * 10_000),
                "stopAtrMultipleBps": 15_000,
                "collarFloorBps": 50,
                "collarCapBps": 150,
                "volTargetBps": 1_500,
            },
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 15,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": float(min(adv[ETFS.index(s)] for s in (SECTORS if key.startswith("sector") else ETFS))),
            "bornAt": born_at.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
        payload = {
            "manifest": manifest,
            "registeredCohort": cohort,
            **opening_paths(family, (0,), i),
            "incumbentSleeveReturns": baseline.T.tolist(),
            "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
            "totalTrialsEvaluated": len(family),
        }
        input_json = work / f"{key}.json"
        with input_json.open("x") as stream:
            stream.write(canonical_json_dumps(payload))
        result = json.loads(
            subprocess.check_output([*command, str(input_json), "--registry", str(registry)], text=True)
        )
        results[key] = {**result, "reference_adv_usd": manifest["referenceAdvUsd"]}
    return results


def research_gates(sweep: dict, canonical: dict, discovery: dict) -> dict:
    """Keep the extra ALPHA-27 vetoes separate from the shared canonical gates."""
    chosen, leave_out = sweep["trials"][model.SELECTED], sweep["leave_one_etf_out"]
    if set(leave_out) != set(ETFS) or set(discovery) != set(model.TRIAL_IDS):
        raise ValueError("missing leave-one-out or recursive evidence")
    for cost in ("5", "10"):
        # Replay the frozen GPU fits independently; neither evaluator may silently drift.
        np.testing.assert_allclose(
            chosen[cost]["test_sharpe"], canonical["cpcv"][cost]["selected_test_sharpe"], rtol=0, atol=1e-10
        )
        np.testing.assert_allclose(
            chosen[cost]["sharpe"], canonical["cost_surface"][cost]["sharpe"], rtol=0, atol=1e-10
        )

    def passes(costs):
        for cost in ("5", "10"):
            row = costs[cost]
            if not (
                row["sharpe"] is not None
                and row["sharpe"] >= PROMOTION_GATES[f"sharpe_{cost}bp_min"]
                and abs(row["rho_B0"]) < PROMOTION_GATES["abs_rho_b0_lt"]
                and abs(row["rho_MacroV3"]) < PROMOTION_GATES["abs_rho_macro_v3_lt"]
                and row["mean_log_growth_over_shy"] > 0
            ):
                return False
        return True

    failed_symbols = [name for name in ETFS if not passes(leave_out[name])]
    gates = {
        "canonical": all(canonical["dev_gates"].values()),
        "strict_both_fees": passes(chosen),
        "leave_one_etf_out": not failed_symbols,
        "recursive": (
            discovery[model.SELECTED]["verdict"] == "QUALIFIED_FOR_AUTHORITY_REVIEW"
            and discovery[model.SELECTED]["grantsLiveCapitalAuthority"] is False
        ),
        "causal_orders": (
            len(sweep["causality"]) == 6 and all(row["max_order_delta"] == 0 for row in sweep["causality"])
        ),
    }
    return {"gates": gates, "leave_out_failures": failed_symbols, "sealed_looks": 0}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    for name, paths in {
        "prepare": ("pack", "output"),
        "colab": ("input", "sweep"),
        "reference": ("input", "sweep"),
        "recursive": ("input", "sweep", "cohort", "registry", "work"),
        "gates": ("sweep", "canonical", "discovery"),
    }.items():
        command = actions.add_parser(name)
        for path in paths:
            command.add_argument(path, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    torch.set_num_threads(4)
    if args.action == "prepare":
        result = prepare(args.pack, args.output)
    elif args.action == "colab":
        result = asyncio.run(colab(args.input, args.sweep))
    elif args.action == "reference":
        data = args.input.read_bytes()
        sweep = model.development_sweep(load_tensor(io.BytesIO(data)), torch.device("cpu"))
        sweep["tensor_sha256"] = hashlib.sha256(data).hexdigest()
        with args.sweep.open("xb") as stream:
            stream.write(gzip.compress(canonical_json_dumps(sweep).encode(), mtime=0))
        result = {"device": sweep["device"], "max_date": sweep["max_date"], "sweep_sha256": sha256_file(args.sweep)}
    elif args.action == "recursive":
        result = recursive(args.input, args.sweep, args.cohort, args.registry, args.work)
    else:
        with gzip.open(args.sweep, "rt", encoding="utf-8") as stream:
            sweep = json.load(stream)
        result = research_gates(sweep, json.loads(args.canonical.read_text()), json.loads(args.discovery.read_text()))
    print(canonical_json_dumps(result))


if __name__ == "__main__":
    main()
