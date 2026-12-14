import hashlib
import json
import subprocess
from functools import cache
from pathlib import Path
from zipfile import ZipFile

import pytest

from bayn_research.experiments.archive import materialize
from bayn_research.experiments.layout import (
    archived_revision,
    cohort_path,
    committed_study_bytes,
    legacy_study_relpaths,
    ontology_delta_path,
    preregistration_path,
    protocol_path,
    receipt_path,
    report_path,
    study_slug,
)
from bayn_research.experiments.ledger import ExperimentRecord
from bayn_research.receipt_integrity import (
    EXPERIMENTS,
    check_report_binding,
    read_receipt,
    receipt_paths,
    report_path_for_receipt,
    validate_experiments_layout,
)

# ALPHA-14 predates the ExperimentRecord receipt layout. These are published auxiliary
# artifacts, not ledger entries. Pin the exceptions by name and bytes, never by a schema hint
# that would let a new malformed experiment receipt bypass validation.
ALPHA14_AUXILIARIES = {
    "development-cpu.json": "e16dcd84abfa05ead0c0e606e41c78c992859eaa24187babd0ed0e3aa7bb1961",
    "models-cpu.json": "1584025fb87972a5655daaab1f811446934e05c0b2c00de2984f3933ab6d3ceb",
    "knowledge-delta.json": "646a671b07bce4d340f57984045bda78d9d0668c71d958cdeb58c69460d1064e",
}
RECEIPTS = receipt_paths()


def test_required_receipts_are_present():
    alpha14_names = {path.name for path in RECEIPTS if path.parent.name == "alpha14"}
    assert ALPHA14_AUXILIARIES.keys() <= alpha14_names
    assert any(path.parent.name != "alpha14" for path in RECEIPTS)


@pytest.mark.parametrize(
    "receipt",
    RECEIPTS,
    ids=lambda path: f"{path.parent.name}/{path.name}",
)
def test_receipt_integrity(receipt: Path):
    raw = receipt.read_bytes()
    payload = read_receipt(raw)
    if receipt.parent.name == "alpha14" and receipt.name in ALPHA14_AUXILIARIES:
        assert hashlib.sha256(raw).hexdigest() == ALPHA14_AUXILIARIES[receipt.name]
        return

    ExperimentRecord.from_dict(payload)
    check_report_binding(payload, report_path_for_receipt(receipt))


def test_report_binding_checks_exact_bytes_and_fails_if_report_is_missing(tmp_path):
    report = tmp_path / "report.md"
    report.write_bytes(b"# Results\n")
    sample = EXPERIMENTS / "studies" / "alpha17" / "receipt.json"
    record = ExperimentRecord.from_dict(
        {
            **read_receipt(sample.read_bytes()),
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


def test_layout_guard_rejects_stray_root_files_and_unstructured_study_artifacts(tmp_path: Path):
    experiments = tmp_path / "experiments"
    study = experiments / "studies" / "alpha99"
    study.mkdir(parents=True)
    (experiments / "ledger.jsonl").write_text("", encoding="utf-8")
    (experiments / "cohort-registry.json").write_text("{}\n", encoding="utf-8")
    (study / "report.md").write_text("# ALPHA-99\n", encoding="utf-8")
    assert validate_experiments_layout(experiments) == [study]

    # Stray file at experiments root fails closed
    stray_root = experiments / "alpha99-retrospective-cohort.json"
    stray_root.write_text("{}\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unexpected entries"):
        validate_experiments_layout(experiments)
    stray_root.unlink()

    # Legacy flat directory fails closed
    legacy_dir = experiments / "reports"
    legacy_dir.mkdir()
    with pytest.raises(ValueError, match="Unexpected entries"):
        validate_experiments_layout(experiments)
    legacy_dir.rmdir()

    # Stray artifact inside a study directory fails closed
    stray_file = study / "scratch.log"
    stray_file.write_text("noise\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unexpected file"):
        validate_experiments_layout(experiments)
    stray_file.unlink()

    # Bad study directory name fails closed
    bad_dir = experiments / "studies" / "misc-experiment"
    bad_dir.mkdir()
    (bad_dir / "report.md").write_text("# bad\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid study directory name"):
        validate_experiments_layout(experiments)


def test_layout_helpers_match_checked_in_study_paths():
    assert study_slug("ALPHA-58") == "alpha58"
    assert study_slug("alpha18b") == "alpha18b"
    assert preregistration_path("ALPHA-58").is_file()
    assert receipt_path("ALPHA-58").is_file()
    assert report_path("ALPHA-58").is_file()
    assert ontology_delta_path("ALPHA-58").is_file()
    assert cohort_path("ALPHA-39").is_file()
    assert receipt_path("ALPHA-39", phase="colab-development").is_file()
    assert report_path("ALPHA-39", phase="colab-development").is_file()
    assert legacy_study_relpaths("services/bayn/research/experiments/studies/alpha29/cohort.json") == (
        "services/bayn/research/experiments/alpha29-retrospective-cohort.json",
    )
    assert legacy_study_relpaths("services/bayn/research/experiments/studies/alpha34/protocol.md") == (
        "services/bayn/research/experiments/reports/alpha34-protocol.md",
    )
    assert legacy_study_relpaths("services/bayn/research/experiments/studies/alpha50/preregistration.json") == (
        "services/bayn/research/experiments/preregistrations/alpha50.json",
        "services/bayn/research/experiments/alpha50-preregistration.json",
    )
    assert committed_study_bytes(archived_revision(), cohort_path("ALPHA-29")) == cohort_path("ALPHA-29").read_bytes()
    assert (
        committed_study_bytes(archived_revision(), protocol_path("ALPHA-34")) == protocol_path("ALPHA-34").read_bytes()
    )
    with pytest.raises(ValueError, match="Invalid Bayn study identifier"):
        study_slug("../escape")


def test_archive_is_verified_before_materialization(tmp_path):
    name = "services/bayn/research/experiments/studies/alpha99/report.md"
    payload = b"# Private result\n"
    archive = tmp_path / "archive.zip"
    with ZipFile(archive, "w") as packed:
        packed.writestr(name, payload)
    wire = archive.read_bytes()
    members = {name: hashlib.sha256(payload).hexdigest()}
    pointer = {
        "archiveBytes": len(wire),
        "sha256": hashlib.sha256(wire).hexdigest(),
        "files": 1,
        "membersSha256": hashlib.sha256(json.dumps(members, separators=(",", ":")).encode()).hexdigest(),
    }
    destination = tmp_path / "experiments"
    with pytest.raises(ValueError, match="pinned inventory"):
        materialize(archive, destination, {**pointer, "files": 2})
    assert not destination.exists()

    materialize(archive, destination, pointer)
    assert (destination / "studies/alpha99/report.md").read_bytes() == payload
    with pytest.raises(FileExistsError, match="new private destination"):
        materialize(archive, destination, pointer)


def test_archived_registration_is_verified_separately_from_git_source(monkeypatch, tmp_path):
    from bayn_research.experiments import layout, run_alpha42
    from bayn_research.research_paths import RESEARCH_ROOT

    checkout_source = RESEARCH_ROOT / "pyproject.toml"
    assert layout.source_commit([checkout_source], registration_path=run_alpha42.REGISTRATION)

    forged = tmp_path / "studies" / "alpha42" / "preregistration.json"
    forged.parent.mkdir(parents=True)
    forged.write_bytes(run_alpha42.REGISTRATION.read_bytes() + b" ")
    monkeypatch.setattr(layout, "EXPERIMENTS_DIR", tmp_path)
    with pytest.raises(ValueError, match="Preregistration differs from the verified archive"):
        layout.source_commit([checkout_source], registration_path=forged)


@cache
def _head_commit(root: Path) -> str:
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


def _git_blobs(root: Path, commit: str, paths: tuple[str, ...]) -> list[bytes]:
    query = "".join(f"{commit}:{path}\n" for path in paths).encode()
    output = subprocess.run(
        ["git", "cat-file", "--batch"],
        cwd=root,
        input=query,
        capture_output=True,
        check=True,
    ).stdout
    blobs: list[bytes] = []
    offset = 0
    for path in paths:
        newline = output.index(b"\n", offset)
        header = output[offset:newline].split()
        assert len(header) == 3 and header[1] == b"blob", f"unexpected git cat-file header for {path}: {header!r}"
        size = int(header[2])
        start = newline + 1
        end = start + size
        blobs.append(output[start:end])
        assert output[end : end + 1] == b"\n"
        offset = end + 1
    assert offset == len(output)
    return blobs


@pytest.mark.parametrize("study_id", ["ALPHA-44", "ALPHA-47", "ALPHA-49"])
def test_formal_replay_binds_archive_registration_and_current_git_source(study_id):
    from bayn_research.experiments import alpha44_formal, alpha47_formal
    from bayn_research.experiments.run_alpha49 import ALPHA49

    if study_id == "ALPHA-47":
        verify = alpha47_formal.verify_source
        sources = alpha47_formal.WORKER_SOURCES
    else:
        study = alpha44_formal.ALPHA44 if study_id == "ALPHA-44" else ALPHA49
        sources = study.sources

        def verify(binding):
            alpha44_formal.verify_source(binding, study=study)

    root = alpha44_formal.ROOT
    commit = _head_commit(root)
    paths = tuple(f"{alpha44_formal.SRC}/bayn_research/{source}" for source in sources)
    source_digest = hashlib.sha256()
    for path, raw in zip(paths, _git_blobs(root, commit, paths), strict=True):
        source_digest.update(path.encode() + b"\0" + hashlib.sha256(raw).digest())
    binding = {
        "source_commit": commit,
        "source_bundle_sha256": source_digest.hexdigest(),
        "preregistration_sha256": hashlib.sha256(preregistration_path(study_id).read_bytes()).hexdigest(),
    }

    verify(binding)
    for digest in ("source_bundle_sha256", "preregistration_sha256"):
        with pytest.raises(ValueError):
            verify({**binding, digest: "0" * 64})
