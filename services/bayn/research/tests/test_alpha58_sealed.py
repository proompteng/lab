import datetime as dt
import json
from hashlib import sha256
from pathlib import Path

import numpy as np
import pytest

from bayn_research.kernels.xbrl_factor_ops import (
    align_admitted_filing_events,
    align_snapshots,
    parse_admitted_company_facts,
    parse_company_facts,
)
from bayn_research.models.alpha42_features import RESIDUAL_NAMES, RISK_NAMES, SEEDS, TUG_NAMES, WIDTH
from bayn_research.studies.alpha58.inputs import require_prefix

torch = pytest.importorskip("torch")

from bayn_research.data.alpha34_equities import SESSIONS  # noqa: E402
from bayn_research.experiments.alpha49_protocol import EXPERTS  # noqa: E402
from bayn_research.experiments.alpha50_protocol import LABELS  # noqa: E402
from bayn_research.models.alpha42_cuda import CudaFitter, FrozenPolicyBank, PolicyBank  # noqa: E402
from bayn_research.models.alpha42_features import CADENCE, WARMUP  # noqa: E402
from bayn_research.studies.alpha58 import sealed  # noqa: E402


@pytest.fixture
def weights():
    policies = len(EXPERTS) * len(SEEDS)
    features = len(RISK_NAMES) + len(TUG_NAMES) + len(RESIDUAL_NAMES)
    tensors = {
        "embed": np.zeros((policies, features, WIDTH), dtype=np.float32),
        "attention": np.zeros((policies, WIDTH, 1), dtype=np.float32),
        "gate": np.zeros((policies, WIDTH, WIDTH), dtype=np.float32),
        "residual": np.zeros((policies, WIDTH, WIDTH), dtype=np.float32),
        "score": np.zeros((policies, WIDTH, 1), dtype=np.float32),
        "log_tau": np.zeros(policies, dtype=np.float32),
    }
    tensors["embed"][:, 0, 0] = np.arange(1, policies + 1) / policies
    tensors["score"][:, 0, 0] = 2
    return tensors


def test_frozen_policy_runs_exact_forward_without_parameters_or_gradients(tmp_path, weights):
    checkpoint = tmp_path / "checkpoint.npz"
    np.savez(checkpoint, **weights)
    digest = sha256(checkpoint.read_bytes()).hexdigest()
    device = torch.device("cpu")
    rng = torch.random.get_rng_state()
    bank = FrozenPolicyBank(checkpoint, digest, device, arms=EXPERTS)
    assert torch.equal(torch.random.get_rng_state(), rng)
    assert not bank.training and not list(bank.parameters())
    for name, values in weights.items():
        assert np.array_equal(getattr(bank, name).numpy(), values)
    stock = torch.zeros((1, 2, weights["embed"].shape[1]))
    stock[..., 0] = torch.tensor([0.5, -0.25])
    stock.requires_grad_()
    args = (stock, torch.empty((1, 0)), torch.tensor([[True, True]]))
    actual = bank(*args)
    expected = 2 * (stock.detach()[0, :, 0] * torch.from_numpy(weights["embed"][:, :1, 0])).tanh()[None]
    assert torch.equal(actual, expected) and torch.equal(bank(*args), actual)
    assert not actual.requires_grad
    with pytest.raises(ValueError, match="inference-only"):
        bank.train()
    with pytest.raises(ValueError, match="training require CUDA"):
        PolicyBank(None, device)
    with pytest.raises(ValueError, match="training requires CUDA"):
        CudaFitter(None, None, None, device, model=bank)


@pytest.mark.parametrize("defect", ["extra", "missing", "dtype", "nonfinite", "width"])
def test_frozen_policy_rejects_incompatible_or_unbound_bytes(tmp_path, weights, defect):
    checkpoint = tmp_path / "checkpoint.npz"
    if defect == "extra":
        weights["regime"] = weights["attention"]
    elif defect == "missing":
        weights.pop("log_tau")
    elif defect == "dtype":
        weights["gate"] = weights["gate"].astype(np.float64)
    elif defect == "nonfinite":
        weights["residual"][0, 0, 0] = np.nan
    else:
        weights["embed"] = weights["embed"][..., :-1]
    np.savez(checkpoint, **weights)
    with pytest.raises(ValueError, match="SHA-256"):
        FrozenPolicyBank(checkpoint, "0" * 64, torch.device("cpu"), arms=EXPERTS)
    with pytest.raises(ValueError, match=r"checkpoint (members|tensor)"):
        FrozenPolicyBank(checkpoint, sha256(checkpoint.read_bytes()).hexdigest(), torch.device("cpu"), arms=EXPERTS)


def test_admitted_original_filings_wait_a_full_session_without_opening_the_dev_parser():
    cik = "0000000001"
    rows = [
        {"end": end, "filed": filed, "val": value, "form": "10-Q", "accn": f"0000000001-24-{i:06d}"}
        for i, (end, filed, value) in enumerate(
            [
                ("2023-09-30", "2023-11-10", 10),
                ("2023-09-30", "2024-01-02", 99),
                ("2023-12-31", "2024-01-03", 20),
                ("2023-12-31", "2024-01-08", 99),
            ]
        )
    ]
    facts = {"cik": 1, "facts": {"us-gaap": {"Assets": {"units": {"USD": rows}}}}}
    dates = np.array(["2023-12-28", "2023-12-29", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"])

    def assets(book, end):
        return (book["assets"][end][None][1],)

    assert len(parse_company_facts(facts, cik)) == 1
    events = {cik: parse_admitted_company_facts(facts, cik, through=dt.date(2024, 1, 5))}
    assert len(events[cik]) == 3
    with pytest.raises(ValueError, match="development-only"):
        align_snapshots(dates, events, 1, assets, first_reported=True)
    aligned = align_admitted_filing_events(dates.astype("datetime64[D]"), events, 1, assets, first_reported=True)
    assert np.isnan(aligned[0, 0])
    assert aligned[1:, 0].tolist() == [10, 10, 10, 10, 20]


def test_prefix_verifier_requires_identical_bits_and_keeps_the_suffix_out_of_the_comparison():
    registered = np.zeros(SESSIONS)
    rebuilt = np.r_[registered, 42.0]
    require_prefix("baseline", rebuilt, registered)
    rebuilt[0] = -0.0
    with pytest.raises(ValueError, match="registered baseline prefix"):
        require_prefix("baseline", rebuilt, registered)


def test_first_native_phase_defers_whole_review_without_synthetic_marks():
    dates = np.array(["2023-12-29", "2024-01-02", "2024-01-03"])
    bars = np.full((3, 2, 4), 100.0)
    bars[1, 1] = np.nan
    daily = np.broadcast_to([0.25, -0.25], (3, len(LABELS), 2))
    returns, turnover, _ = sealed.replay_grid(dates, bars, daily)
    phase = (SESSIONS - 1 - WARMUP) % CADENCE
    assert (returns[:, phase, :, 0] == 0).all()
    assert (turnover[:, phase, :, 0] == 0).all()
    assert (turnover[:, phase, :, 1] == 0.5).all()
    assert (returns[:, phase, sealed.FEE5, 1] < 0).all()


def test_development_filing_digest_excludes_holdout_vintages(tmp_path, monkeypatch):
    from bayn_research.data.alpha44 import encode_original_facts
    from bayn_research.studies.alpha58 import inputs

    symbol, cik = "TEST", "0000000001"
    template = {"end": "2023-09-30", "form": "10-Q"}
    rows = [
        template | {"filed": "2023-11-10", "val": 10, "accn": "0000000001-23-000001"},
        template | {"filed": "2024-01-02", "val": 99, "accn": "0000000001-24-000001"},
    ]
    facts = {"cik": 1, "facts": {"us-gaap": {"Assets": {"units": {"USD": rows}}}}}
    admitted = parse_admitted_company_facts(facts, cik, through=dt.date(2024, 1, 5))
    original = encode_original_facts({cik: parse_company_facts(facts, cik)})
    monkeypatch.setattr(inputs, "STOCKS", (symbol,))
    monkeypatch.setattr(inputs, "resolve_ciks", lambda *_: {symbol: (cik,)})
    monkeypatch.setattr(inputs, "original_facts", lambda *_, through: admitted)
    monkeypatch.setattr(inputs, "quarters", lambda book, end: [book["assets"][end][None][1]] * len(inputs.FACTORS))
    dates = np.array(["2023-12-28", "2023-12-29", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"])
    dev = tmp_path / "dev"
    rebuilt = inputs.load_quality(dates, dev, {symbol: sha256(original).hexdigest()})
    assert (dev / f"{symbol}.json.gz").read_bytes() == original
    assert np.isnan(rebuilt[0, 0, 0])
    assert (rebuilt[1:, 0, 0] == 10).all()
    with pytest.raises(ValueError, match="original-vintage development filing digest mismatch"):
        inputs.load_quality(dates, tmp_path / "mismatch", {symbol: "0" * 64})


def test_market_export_removed_if_loading_fails(tmp_path, monkeypatch):
    tape = tmp_path / "sealed-market.json.gz"

    def exporter(phase, path):
        assert phase == "alpha58-holdout" and path == tape
        path.write_text("invalid tape")

    monkeypatch.setattr(sealed, "run_exporter", exporter)
    with pytest.raises(OSError, match="Not a gzipped file"):
        sealed.score(tmp_path, {}, None, {})
    assert not tape.exists()


def test_one_shot_claim_precedes_scoring_and_failure_cleans_the_tape(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_ARTIFACTS_ENDPOINT", sealed.GALACTIC)
    monkeypatch.setenv("AGENT_RUN_UID", "fixture-run")
    monkeypatch.delenv("COLAB_RELEASE_TAG", raising=False)
    monkeypatch.setattr(Path, "is_file", lambda self: True)
    monkeypatch.setattr(sealed.torch, "set_num_threads", lambda _: None)
    monkeypatch.setattr(sealed.torch, "use_deterministic_algorithms", lambda _: None)
    monkeypatch.setattr(sealed, "FrozenPolicyBank", lambda *args, **kwargs: None)

    monkeypatch.setattr(sealed, "verify_prior_attempt", lambda _: None)
    monkeypatch.setattr(
        sealed,
        "stage_frozen_release",
        lambda _: ({"checkpoint.npz": {"sha256": "f" * 64}}, {"panel_sha256": "d" * 64}, {}),
    )
    claims, tapes, preflights = [], [], []

    def exporter(*args):
        assert args == ("alpha58-preflight",)
        preflights.append(args)

    def lock(data, key, content_type, *, allow_existing=False):
        assert key.endswith("2024-01-02--2026-11-25.sealed-lock-v2.json")
        assert key != sealed.PRIOR_LOCK_KEY and not allow_existing
        assert content_type == "application/json"
        assert preflights
        assert json.loads(data)["prior_incomplete_lock_sha256"] == sealed.PRIOR_LOCK_SHA256
        assert json.loads(data)["prior_sessions_scored"] == 0
        if claims:
            raise RuntimeError("PUT HTTP 412")
        claims.append(data)
        return {"sha256": sha256(data).hexdigest()}

    def score(directory, *args):
        assert len(claims) == 1
        export = directory / "test-tape"
        export.touch()
        tapes.append(export)
        raise ValueError("prefix mismatch")

    monkeypatch.setattr(sealed, "put_verified", lock)
    monkeypatch.setattr(sealed, "score", score)
    monkeypatch.setattr(sealed, "upload", lambda *args: pytest.fail("no summary can be published"))

    def failed_preflight(*args):
        raise ValueError("preflight rejected")

    monkeypatch.setattr(sealed, "run_exporter", failed_preflight)
    with pytest.raises(ValueError, match="preflight rejected"):
        sealed.run(tmp_path / "output")
    assert not claims and not tapes
    monkeypatch.setattr(sealed, "run_exporter", exporter)
    with pytest.raises(ValueError, match="prefix mismatch"):
        sealed.run(tmp_path / "output")
    assert len(tapes) == 1 and not tapes[0].exists()
    with pytest.raises(RuntimeError, match="PUT HTTP 412"):
        sealed.run(tmp_path / "output")
    assert len(tapes) == 1 and not (tmp_path / "output").exists()
