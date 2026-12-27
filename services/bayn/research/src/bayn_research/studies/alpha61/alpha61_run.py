"""Prepare the approved ALPHA-61 export and run one scoped Google Colab CUDA study."""

import argparse
import asyncio
import json
import zipfile
from dataclasses import replace
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha54_formal import registered_alpha50
from bayn_research.experiments.layout import preregistration_path
from bayn_research.experiments.run_alpha44 import ALPHA44, run_colab
from bayn_research.experiments.run_alpha54 import read_market
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.studies.alpha61.alpha61_panel import filing_features, load_panel, save_npz
from bayn_research.studies.alpha61.alpha61_protocol import (
    ETFS,
    EXPERIMENT,
    LABELS,
    RESULT_BYTES,
    SLOT_DEADLINE,
    SLOT_SECONDS,
    WARMUP,
    registration,
)

OUTPUTS = ("canonical.json", "gpu.json", "phases.npz", "progress.log")
REGISTRATION = preregistration_path(EXPERIMENT)
SHARED = ROOT / "src" / "bayn_research" / "experiments"
ALPHA61 = replace(
    ALPHA44,
    experiment=EXPERIMENT,
    primary="preregistered-phase-pooled-selection",
    labels=LABELS,
    warmup=WARMUP,
    protocol=lambda: json.loads(json.dumps(registration())),
    registration_path=REGISTRATION,
    runner_path=Path(__file__),
    local_sources=(
        ROOT / "scripts" / "alpha14-inputs.ts",
        SHARED / "run_alpha54.py",
        SHARED / "run_alpha57.py",
    ),
    sources=tuple(
        sorted(
            {
                *ALPHA44.sources,
                "experiments/alpha42_eval.py",
                "experiments/alpha44_worker.py",
                "experiments/alpha50_protocol.py",
                "models/alpha54_sleeve4.py",
                "data/alpha44.py",
                "studies/alpha61/alpha61_panel.py",
                "experiments/alpha44_protocol.py",
                "experiments/alpha49_protocol.py",
                "experiments/alpha54_protocol.py",
                "studies/alpha61/alpha61_protocol.py",
                "studies/alpha61/alpha61_fit.py",
                "studies/alpha61/alpha61_graph.py",
                "studies/alpha61/alpha61_worker.py",
                "studies/alpha61/alpha61_scoring.py",
                "kernels/gpu_ops.py",
                "kernels/opening_batch.py",
                "kernels/xbrl_factor_ops.py",
                "studies/alpha61/alpha61_ca5.py",
                "models/edgar_pead.py",
                "models/sec_nlp_lazy_prices.py",
            }
        )
    ),
    worker_module="bayn_research.studies.alpha61.alpha61_worker",
    outputs=OUTPUTS,
    max_result_bytes=RESULT_BYTES,
    result_page_bytes=CHUNK_BYTES,
    slot_wait_seconds=SLOT_SECONDS,
    max_wait_seconds=SLOT_DEADLINE,
    # Existing colab_runner ranks allowed families in the registered H100/G4/A100/L4/T4 order.
    rank_all_gpu_specs=False,
    extra_inputs=(("signals.npz", "signals_sha256"),),
    panel_loader=load_panel,
    result_compression=zipfile.ZIP_LZMA,
)


def pivots(length):
    return tuple(WARMUP + (length - WARMUP) * i // 4 for i in (1, 2, 3))


def prepare(market, facts, output):
    digest = sha256_file(market)
    panel, stamp = read_market(market)
    if sha256_file(market) != digest:
        raise ValueError("ALPHA-61 market file changed during admission")
    peer, peer_evidence = registered_alpha50(panel.dates[WARMUP:])
    ratios, filings, probes = filing_features(panel.dates, facts, pivots=pivots(len(panel.dates)))
    output.mkdir(mode=0o700)
    save_npz(
        output / "panel.npz",
        equity_dates=panel.dates,
        equity_symbols=[*STOCKS, *ETFS],
        equity_bars=np.concatenate((panel.stocks, panel.etfs[:, [panel.etf_symbols.index(s) for s in ETFS]]), axis=1),
        stock_mask=np.arange(len(STOCKS) + len(ETFS)) < len(STOCKS),
        baseline=panel.baseline,
    )
    save_npz(
        output / "signals.npz",
        filings=ratios,
        alpha50=np.r_[np.full(WARMUP, np.nan), peer],
        **{f"filing_pivot_{pivot}": array for pivot, array in zip(pivots(len(panel.dates)), probes, strict=True)},
    )
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [stamp]}), witness)
    binding = {
        "pack_sha256": digest,
        "panel_sha256": sha256_file(output / "panel.npz"),
        "signals_sha256": sha256_file(output / "signals.npz"),
        "calendar_sha256": sha256_file(witness),
        "filings_sha256": filings,
        "alpha50": peer_evidence,
        "sessions": len(panel.dates),
        "etfs": list(ETFS),
    }
    write_json(output / "inputs.json", binding)
    return binding


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_colab(*args, study=ALPHA61))),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda p: Path(p).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
