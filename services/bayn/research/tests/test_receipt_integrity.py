import hashlib
from pathlib import Path

import pytest

from bayn_research.experiments.ledger import ExperimentRecord
from bayn_research.receipt_integrity import EXPERIMENTS, check_report_binding, read_receipt, receipt_paths

# ALPHA-14 predates the ExperimentRecord receipt layout. These are published auxiliary
# artifacts, not ledger entries. Pin the exceptions by name and bytes, never by a schema hint
# that would let a new malformed experiment receipt bypass validation.
ALPHA14_AUXILIARIES = {
    "alpha14-development-cpu.json": "e16dcd84abfa05ead0c0e606e41c78c992859eaa24187babd0ed0e3aa7bb1961",
    "alpha14-models-cpu.json": "1584025fb87972a5655daaab1f811446934e05c0b2c00de2984f3933ab6d3ceb",
    "alpha14-knowledge-delta.json": "646a671b07bce4d340f57984045bda78d9d0668c71d958cdeb58c69460d1064e",
}
RECEIPTS = receipt_paths()


def test_required_receipts_are_present():
    assert ALPHA14_AUXILIARIES.keys() <= {path.name for path in RECEIPTS}
    assert any(path.name not in ALPHA14_AUXILIARIES for path in RECEIPTS)


@pytest.mark.parametrize("receipt", RECEIPTS, ids=lambda path: path.name)
def test_receipt_integrity(receipt: Path):
    raw = receipt.read_bytes()
    payload = read_receipt(raw)
    if receipt.name in ALPHA14_AUXILIARIES:
        assert hashlib.sha256(raw).hexdigest() == ALPHA14_AUXILIARIES[receipt.name]
        return

    ExperimentRecord.from_dict(payload)
    check_report_binding(payload, EXPERIMENTS / "reports" / f"{receipt.stem}.md")


def test_report_binding_checks_exact_bytes_and_fails_if_report_is_missing(tmp_path):
    report = tmp_path / "experiment.md"
    report.write_bytes(b"# Results\n")
    record = ExperimentRecord.from_dict(
        {
            **read_receipt((EXPERIMENTS / "receipts" / "alpha17-vrp-cross-asset-carry.json").read_bytes()),
            "artifact_sha256": hashlib.sha256(report.read_bytes()).hexdigest(),
        }
    )
    check_report_binding(record.to_dict(), report)
    report.write_bytes(b"# Results\r\n")
    with pytest.raises(ValueError, match="stale artifact_sha256"):
        check_report_binding(record.to_dict(), report)
    report.unlink()
    with pytest.raises(ValueError, match="missing report"):
        check_report_binding(record.to_dict(), report)
