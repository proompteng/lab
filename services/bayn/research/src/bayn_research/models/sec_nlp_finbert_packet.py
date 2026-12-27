"""Text-only FinBERT transfer for ALPHA-18B. Market and XBRL data stay on Galactic."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import re
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from bayn_research.models import sec_nlp_lazy_prices as sec_nlp

DEVICE = "NVIDIA L4"
SUFFIX = ".json.gz"


def _gzip_json(data: object) -> bytes:
    return gzip.compress(json.dumps(data, allow_nan=False, separators=(",", ":")).encode(), mtime=0)


def _batch(rows: Sequence[sec_nlp.FilingText]) -> bytes:
    return _gzip_json(
        [
            [asdict(row.filing), {k: v for k, v in row.text.items() if k in sec_nlp.DIFF_SECTIONS}, row.comparisons]
            for row in rows
        ]
    )


def _batch_sha(blob: bytes) -> str:
    # Gunzip before hashing so identical text rebuilt on a different Python/zlib has the same identity.
    return hashlib.sha256(gzip.decompress(blob)).hexdigest()


def pack(sec_dir: Path, target: Path, symbols: Sequence[str]) -> str:
    """Emit one cutoff-checked compressed batch per issuer, with no market, facts, or raw HTML."""
    if len(set(symbols)) != len(symbols) or any(not re.fullmatch(r"[A-Z][A-Z.-]*", s) for s in symbols):
        raise ValueError("Invalid issuer list for FinBERT")
    sec = sec_nlp.load_sec_inputs(sec_dir, symbols)
    if sec.coverage["errors"] or any(not sec.records[s] for s in symbols):
        raise ValueError("Cannot transfer incomplete text evidence")
    target.mkdir(parents=True, exist_ok=True)
    identities = {}
    for symbol in symbols:
        path = target / f"{symbol}{SUFFIX}"
        blob = _batch(sec.records[symbol])
        path.write_bytes(blob)
        identities[symbol] = _batch_sha(blob)
    return sec_nlp._sha(identities)


def _decode_batch(symbol: str, blob: bytes) -> list[sec_nlp.FilingText]:
    rows = []
    for meta, text, comparisons in json.loads(gzip.decompress(blob)):
        filing = sec_nlp.Filing(**meta)
        accepted, _ = sec_nlp.parse_edgar_acceptance_et(filing.accepted, filing.filed)
        if (
            filing.symbol != symbol
            or max(filing.filed, accepted) > sec_nlp.CANONICAL_DEV_CUTOFF
            or not text.get("body")
            or not set(text) <= set(sec_nlp.DIFF_SECTIONS)
        ):
            raise ValueError("Unexpected issuer, date, or section in FinBERT text packet")
        rows.append(sec_nlp.FilingText(filing, text, comparisons))
    return rows


def _comparable(doc: sec_nlp.FilingText) -> bool:
    return any(c["lexical"] for c in doc.comparisons.values())


def encode(packet: Path, output: Path, *, expected_sha256: str) -> dict:
    """Run L4 inference once; return only per-filing dense comparisons and aggregate telemetry."""
    blobs = {p.name.removesuffix(SUFFIX): p.read_bytes() for p in sorted(packet.glob(f"*{SUFFIX}"))}
    digest = sec_nlp._sha({s: _batch_sha(b) for s, b in blobs.items()})
    if digest != expected_sha256 or not blobs:
        raise ValueError("FinBERT text packet does not match Galactic's digest")
    records = [r for symbol, b in blobs.items() for r in _decode_batch(symbol, b)]
    if not records:
        raise ValueError("No admitted FinBERT filings")
    torch = sec_nlp._require_cuda(l4_only=True)
    torch.cuda.reset_peak_memory_stats()
    encodings, embedding = sec_nlp.encode_finbert(
        {(row.filing.symbol, row.filing.accession, name): text for row in records for name, text in row.text.items()},
        device="cuda",
    )
    dense = {
        row.filing.accession: sec_nlp._filing_similarity(row, encodings, sec_nlp.DIFF_SECTIONS)[2:]
        for row in records
        if _comparable(row)
    }
    telemetry = embedding | {
        "gpu": torch.cuda.get_device_name(),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "filings": len(records),
        "issuers": len(blobs),
        "vram_total_bytes": torch.cuda.get_device_properties(0).total_memory,
        "peak_allocated_bytes": torch.cuda.max_memory_allocated(),
    }
    output.write_bytes(_gzip_json({"packet_sha256": digest, "dense": dense, "telemetry": telemetry}))
    return telemetry


def read_finbert_result(path: Path, sec: sec_nlp.SecInputs) -> tuple[dict[str, tuple[float, float]], dict]:
    raw = sec_nlp._read_json_gz(path)
    expected = sec_nlp._sha({s: _batch_sha(_batch(rows)) for s, rows in sec.records.items()})
    telemetry, values = raw["telemetry"], raw["dense"]
    docs = [r for rows in sec.records.values() for r in rows]
    if (
        raw["packet_sha256"] != expected
        or telemetry["gpu"] != DEVICE
        or telemetry["model"] != sec_nlp.FINBERT_MODEL
        or telemetry["revision"] != sec_nlp.FINBERT_REVISION
        or telemetry["filings"] != len(docs)
        or telemetry["issuers"] != len(sec.records)
        or set(values) != {r.filing.accession for r in docs if _comparable(r)}
    ):
        raise ValueError("Incomplete or unmatched L4 FinBERT result")
    dense = {}
    for accession, pair in values.items():
        cosine, sentiment = pair
        if not (math.isfinite(cosine) and abs(cosine) <= 1 + 1e-6 and math.isfinite(sentiment) and abs(sentiment) <= 2):
            raise ValueError(f"Invalid FinBERT comparison for {accession}")
        dense[accession] = (cosine, sentiment)
    return dense, telemetry | {"packet_sha256": expected}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    packing = modes.add_parser("pack")
    packing.add_argument("sec_dir", type=Path)
    packing.add_argument("packet", type=Path)
    packing.add_argument("symbols", nargs="+")
    inference = modes.add_parser("encode")
    inference.add_argument("packet", type=Path)
    inference.add_argument("out", type=Path)
    inference.add_argument("--expected-sha256", required=True)
    args = parser.parse_args()
    if args.mode == "pack":
        print(pack(args.sec_dir, args.packet, args.symbols))
    else:
        print(json.dumps(encode(args.packet, args.out, expected_sha256=args.expected_sha256), allow_nan=False))


if __name__ == "__main__":
    main()
