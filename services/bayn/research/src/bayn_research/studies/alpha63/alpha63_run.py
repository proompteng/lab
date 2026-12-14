"""Prepare and run preregistered ALPHA-63 on an owned Google Colab GPU."""

import argparse
import asyncio
import json
import zipfile
from dataclasses import replace
from io import BytesIO
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import register
from bayn_research.experiments.alpha54_formal import read_object
from bayn_research.experiments.layout import preregistration_path
from bayn_research.experiments.run_alpha54 import read_market
from bayn_research.experiments.run_alpha58 import ALPHA58
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure, Payload
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.studies.alpha63.alpha63_colab import run_colab
from bayn_research.studies.alpha63.alpha63_inputs import load_market
from bayn_research.studies.alpha63.alpha63_protocol import (
    COHORT,
    ETFS,
    EXECUTION_PLAN,
    EXPERIMENT,
    LABELS,
    MARKET_SHA256,
    MAX_RESULT_BYTES,
    MEMBER_IDS,
    PRIMARY,
    WARMUP,
    registration,
)


def validate_panel(path, digest, *, warmup):
    if warmup != WARMUP:
        raise ValueError("ALPHA-63 warmup does not match the registration")
    load_market(path, digest)


def write_panel(path, **arrays):
    # The panel dominates transfer time within the CUDA lease. LZMA lowers
    # its wire size without narrowing any prices, returns, or timestamps.
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_LZMA) as archive:
        for name, array in arrays.items():
            with archive.open(f"{name}.npy", "w") as member:
                np.save(member, array, allow_pickle=False)


STUDY = replace(
    ALPHA58,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    protocol=registration,
    registration_path=preregistration_path(EXPERIMENT),
    runner_path=Path(__file__),
    local_sources=(
        ROOT / "scripts" / "alpha14-inputs.ts",
        ROOT / "src" / "bayn_research" / "experiments" / "run_alpha54.py",
    ),
    sources=tuple(
        sorted(
            {
                *ALPHA58.sources,
                "studies/alpha63/alpha63_device_projection.py",
                "studies/alpha63/alpha63_inputs.py",
                "studies/alpha63/alpha63_protocol.py",
                "studies/alpha63/alpha63_tensor_activity.py",
                "studies/alpha63/alpha63_training.py",
                "studies/alpha63/alpha63_worker.py",
                "models/alpha54_sleeve4.py",
                "studies/alpha63/alpha63_distribution.py",
            }
        )
    ),
    worker_module="bayn_research.studies.alpha63.alpha63_worker",
    outputs=("canonical.json", "gpu.json", "phases.npz", "progress.log"),
    panel_loader=validate_panel,
    extra_inputs=(("filings.zip", "filings_sha256"),),
    max_result_bytes=MAX_RESULT_BYTES,
    result_compression=zipfile.ZIP_LZMA,
    result_page_bytes=CHUNK_BYTES,
    slot_wait_seconds=90,
    max_wait_seconds=3000,
    rank_all_gpu_specs=False,
)


def prepare(market, facts, output):
    from hashlib import sha256

    import pyarrow as pa
    import pyarrow.parquet as pq

    from bayn_research.kernels.xbrl_factor_ops import load_company_facts

    if sha256_file(market) != MARKET_SHA256:
        raise ValueError("ALPHA-63 requires the exact registered ALPHA-54 market export SHA-256")
    panel, stamp = read_market(market)
    if sha256_file(market) != MARKET_SHA256:
        raise ValueError("market export changed while preparing the study")
    output.mkdir(mode=0o700)
    target = output / "panel.npz"
    write_panel(
        target,
        dates=panel.dates,
        symbols=(*STOCKS, *ETFS),
        bars=np.concatenate((panel.stocks, panel.etfs[:, [panel.etf_symbols.index(s) for s in ETFS]]), axis=1),
        baseline=panel.baseline,
    )
    market_digest = sha256_file(target)
    load_market(target, market_digest)
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [stamp]}), witness)
    filings = output / "filings.zip"
    digests = {}
    with zipfile.ZipFile(filings, "w") as archive:
        for symbol in STOCKS:
            path = facts / f"{symbol}.json.gz"
            raw = path.read_bytes()
            entities = load_company_facts(path)
            if not any(entities.values()):
                raise ValueError(f"{symbol}: no original filing evidence")
            digests[symbol] = sha256(raw).hexdigest()
            if sha256_file(path) != digests[symbol]:
                raise ValueError(f"{symbol}: SEC filing changed during preparation")
            archive.writestr(path.name, raw)
    binding = {
        "pack_sha256": MARKET_SHA256,
        "panel_sha256": market_digest,
        "calendar_sha256": sha256_file(witness),
        "filings_sha256": sha256_file(filings),
        "facts_sha256": digests,
        "etfs": list(ETFS),
        "execution_plan": EXECUTION_PLAN,
    }
    write_json(output / "inputs.json", binding)
    return binding


def register_cohort(directory):
    return register(directory, cohort_id=COHORT, member_ids=MEMBER_IDS)


def launch(inputs, output):
    payload, binding, members = run_alpha44.bundle(inputs, study=STUDY)
    return asyncio.run(run_colab(payload, binding, members, output, study=STUDY))


def launch_frozen(inputs, registry, preregistration, output):
    from bayn_research.studies.alpha63.alpha63_formal import read_preregistration_proof, verify_preregistered

    proof = read_preregistration_proof(preregistration)
    reference = verify_preregistered(inputs, preregistration, proof, proof, registry)
    packed = read_object(
        reference["uri"].removeprefix("s3://agents-artifacts/"), reference["sha256"], reference["bytes"]
    )
    payload = Payload(packed, reference["sha256"], DEV_END, 1)
    with zipfile.ZipFile(BytesIO(packed)) as archive:
        members = archive.namelist()
    worker = next(name for name in members if name.endswith("/alpha63_worker.py"))
    module = worker.removeprefix(f"{run_alpha44.SRC}/").removesuffix(".py").replace("/", ".")
    study = replace(STUDY, worker_module=module)
    return asyncio.run(run_colab(payload, proof["binding"], members, output, study=study))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "prepare": (("market", "facts", "output"), prepare),
        "register": (("registry",), register_cohort),
        "gpu": (("inputs", "output"), launch),
        "gpu-frozen": (("inputs", "registry", "preregistration", "output"), launch_frozen),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
