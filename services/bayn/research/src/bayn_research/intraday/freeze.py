"""Bind the Dev decision before opening a physically separate OOS panel."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import torch

from .dataset import Panel, load_dataset, session_date
from .gates import BLOCK, COST_BPS, DRAWS, Evaluation, dev_statistics, wave7_gates

FREEZE_SCHEMA = "bayn.intraday.freeze.v1"
RECEIPT_SCHEMA = "bayn.intraday.receipt.v1"


def _canonical(value: object) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _write(path: Path, value: dict) -> str:
    raw = _canonical(value)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with path.open("xb") as f:
        f.write(raw)
    return _digest(raw)


def write_freeze(
    freeze_path: Path,
    candidates: Sequence[dict],
    family: Sequence[Evaluation],
    selected: int,
    *,
    groups: int = 10,
    purge: int = 5,
    embargo: int = 5,
    seed: int = 0,
) -> str:
    """Freeze an ordered family of Dev specifications and the chosen index. Never overwrite a decision."""
    if len(candidates) != len(family) or not all(isinstance(c, dict) and c for c in candidates):
        raise ValueError("provide one nonempty specification per tested candidate")
    config = dict(groups=groups, purge=purge, embargo=embargo, seed=seed)
    stats = dev_statistics(family, selected, **config)
    candidate = candidates[selected]
    return _write(
        freeze_path,
        {
            "schema": FREEZE_SCHEMA,
            "candidate": candidate,
            "parameter_sha256": _digest(_canonical(candidate)),
            "family_sha256": _digest(_canonical(candidates)),
            "family_size": len(candidates),
            "selected": selected,
            "dev": family[selected].summary(),
            "statistics": stats,
            "protocol": {**config, "draws": DRAWS, "block": BLOCK},
        },
    )


@dataclass(frozen=True)
class UnlockedOOS:
    panel: Panel
    freeze_bytes: bytes

    @property
    def candidate(self) -> dict:
        return json.loads(self.freeze_bytes)["candidate"]


def unlock_oos_after_freeze(
    freeze_path: Path,
    expected_freeze_sha256: str,
    oos_npz_path: str | Path,
    expected_oos_sha256: str,
    *,
    device: str | torch.device = "cpu",
) -> UnlockedOOS:
    """Authenticate the literal frozen bytes before even fetching OOS. Read its dates before its prices."""
    raw = freeze_path.read_bytes()
    if _digest(raw) != expected_freeze_sha256:
        raise ValueError("freeze SHA-256 mismatch")
    frozen = json.loads(raw)
    try:
        dev = frozen["dev"]
        stats = frozen["statistics"]
        protocol = frozen["protocol"]
        if (
            frozen["schema"] != FREEZE_SCHEMA
            or _canonical(frozen) != raw
            or not isinstance(frozen["candidate"], dict)
            or not frozen["candidate"]
            or _digest(_canonical(frozen["candidate"])) != frozen["parameter_sha256"]
            or not re.fullmatch("[0-9a-f]{64}", dev["sha256"])
            or not re.fullmatch("[0-9a-f]{64}", frozen["family_sha256"])
            or frozen["family_size"] < 2
            or not 0 <= frozen["selected"] < frozen["family_size"]
            or session_date(dev["start"]) > session_date(dev["end"])
            or set(dev["metrics"]) != set(map(str, COST_BPS))
            or not all(
                {"net", "sharpe", "calmar", "sortino", "maxdd", "win_rate"} <= m.keys() for m in dev["metrics"].values()
            )
            or protocol["draws"] != DRAWS
            or protocol["block"] != BLOCK
            or not 0 <= stats["2"]["dev_pbo"] <= 1
            or not all(0 <= stats[bp][key] <= 1 for bp in ("2", "3") for key in ("boot_p", "perm_p"))
            or not re.fullmatch("[0-9a-f]{64}", expected_oos_sha256)
        ):
            raise ValueError("invalid freeze or OOS digest")
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError("invalid freeze or OOS digest") from exc
    panel = load_dataset(oos_npz_path, expected_oos_sha256, dev_end=dev["end"], device=device)
    return UnlockedOOS(panel, raw)


def write_receipt(directory: Path, unlocked: UnlockedOOS, candidate: dict, oos: Evaluation) -> dict[str, str]:
    """Write the date-aligned series first, then bind its exact bytes in the receipt."""
    frozen = json.loads(unlocked.freeze_bytes)
    if _digest(_canonical(candidate)) != frozen["parameter_sha256"]:
        raise ValueError("candidate differs from frozen parameters")
    if oos.sha256 != unlocked.panel.sha256 or oos.dates != unlocked.panel.dates:
        raise ValueError("result is not from the unlocked OOS panel")
    checks = wave7_gates({int(k): v for k, v in frozen["statistics"].items()}, oos)
    series = {
        "schema": "bayn.intraday.oos-returns.v1",
        "dates": oos.dates,
        "returns": {bp: arr.tolist() for bp, arr in oos.net_returns.items()},
    }
    returns_hash = _write(directory / "oos_returns.json", series)
    receipt = {
        "schema": RECEIPT_SCHEMA,
        "freeze_sha256": _digest(unlocked.freeze_bytes),
        "freeze": frozen,
        "oos": oos.summary(),
        "oos_returns_sha256": returns_hash,
        "wave7": {"checks": checks, "passed": all(checks.values())},
    }
    receipt_hash = _write(directory / "intraday_receipt.json", receipt)
    return {"intraday_receipt.json": receipt_hash, "oos_returns.json": returns_hash}
