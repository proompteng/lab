"""Execute ALPHA-39 GPU stages and call the unmodified canonical evaluation engine."""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.data.alpha28 import file_sha
from bayn_research.data.alpha39 import (
    CANONICAL_DEV_CUTOFF,
    Document,
    Panel,
    coverage,
    effective_session,
    json_bytes,
    read_pack,
)
from bayn_research.experiments.alpha39_protocol import COSTS, EXPERIMENT, HYPOTHESIS, PHASES, PRIMARY, TRIALS, trial_id
from bayn_research.kernels.alpha39_ops import Risk, bootstrap, rolling_risk, weights
from bayn_research.models.alpha39_sec_gat import (
    GAT,
    REFIT,
    SEEDS,
    WARMUP,
    Encoding,
    Forecaster,
    assemble,
    encode,
    require_cuda,
)

SHOCK_TEXT = (
    "Our credit facilities are exhausted. We halted all production and expect to seek bankruptcy protection. "
    "We previously expected a profitable fiscal year, but have now lost our main customers."
)


def json_file(path: Path, value: dict) -> None:
    with path.open("xb") as file:
        file.write(json_bytes(value) + b"\n")


def tensor_bits(x: torch.Tensor, y: torch.Tensor) -> bool:
    return (
        x.shape == y.shape
        and x.dtype == y.dtype
        and x.detach().cpu().numpy().tobytes() == (y.detach().cpu().numpy().tobytes())
    )


def _shocked_document(doc: Document) -> Document:
    return replace(
        doc, sections={**doc.sections, "risk": SHOCK_TEXT, "mda": SHOCK_TEXT}, links=tuple(sorted({*doc.links, "MSFT"}))
    )


def _encode(panel: Panel, device: torch.device) -> None:
    # Score an altered document on the same CUDA encoder. Rebuild its issuer history, not a synthetic embedding.
    entered = time.monotonic()
    start, stop = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
    start.record()
    encoded = encode(panel.docs, device)
    shock = next(
        i
        for i, d in enumerate(panel.docs)
        if d.filing.symbol == "AAPL"
        and d.filing.filed >= "2020-01-01"
        and d.filing.form == "10-K"
        and {"risk", "mda"} <= d.sections.keys()
    )
    doc = panel.docs[shock]
    altered = _shocked_document(doc)
    issuer = [i for i, d in enumerate(panel.docs) if d.filing.symbol == doc.filing.symbol]
    docs = tuple(altered if i == shock else panel.docs[i] for i in issuer)
    check = encode(docs, device)
    pivot = effective_session(panel.dates, doc.filing)
    prefix = [i for i, row in enumerate(docs) if effective_session(panel.dates, row.filing) < pivot]
    earlier = [issuer[i] for i in prefix]
    if (
        not prefix
        or not tensor_bits(check.vectors[prefix], encoded.vectors[earlier])
        or not tensor_bits(check.sentiment[prefix], encoded.sentiment[earlier])
        or tensor_bits(check.vectors[issuer.index(shock)], encoded.vectors[shock])
    ):
        raise ValueError("real future filing did not change its vector or modified earlier issuer encodings")
    stop.record()
    stop.synchronize()
    np.savez_compressed(
        "encoded.npz",
        vectors=encoded.vectors.cpu().numpy(),
        sentiment=encoded.sentiment.cpu().numpy(),
        anchors=encoded.anchors.cpu().numpy(),
        shock=np.asarray(shock),
        shock_vector=check.vectors[issuer.index(shock)].cpu().numpy(),
        shock_sentiment=check.sentiment[issuer.index(shock)].cpu().numpy(),
    )
    json_file(
        Path("encoding.json"),
        {
            "models": encoded.metadata,
            "gpu_stream_seconds": start.elapsed_time(stop) / 1000,
            "seconds_including_model_download_and_saved_checkpoint": time.monotonic() - entered,
            "bitwise_encoder_prefix": True,
            "unchanged_issuer_filings": len(prefix),
            "shock_accession": doc.filing.accession,
            "shock_first_usable": str(panel.dates[pivot]),
            **coverage(panel.docs, set(panel.symbols.tolist())),
        },
    )


def _load_encoding(device: torch.device) -> tuple[Encoding, int, torch.Tensor, torch.Tensor]:
    with np.load("encoded.npz", allow_pickle=False) as d:
        encoded = Encoding(*(torch.as_tensor(d[key], device=device) for key in ("vectors", "sentiment", "anchors")), {})
        return (
            encoded,
            int(d["shock"]),
            *(torch.as_tensor(d[key], device=device) for key in ("shock_vector", "shock_sentiment")),
        )


def _subset(risk: Risk, rows: torch.Tensor) -> Risk:
    return Risk(risk.covariance[rows], risk.beta[rows], risk.eligible[rows], risk.shrinkage[rows])


def risk_summary(sets: list[dict[str, torch.Tensor]]) -> dict:
    names = (
        "gross",
        "dollar_net",
        "sector_net",
        "beta_net",
        "diagonal_variance_share",
        "forecast_vol",
        "admm_primal_residual",
    )
    merged = {k: torch.cat([r[k] for r in sets]) for k in sets[0]}
    maxima = torch.stack([merged[key].amax() for key in names]).tolist()
    out = dict(zip(names, maxima, strict=True))
    if (
        not np.isfinite(maxima).all()
        or max(out[k] for k in ("dollar_net", "sector_net", "beta_net")) > 1e-10
        or out["gross"] > 1 + 1e-12
        or out["diagonal_variance_share"] > 0.10 + 1e-12
        or out["forecast_vol"] > 0.10 + 1e-8
    ):
        raise ValueError(f"ALPHA-39 infeasible target: {out}")
    live = merged["gross"] > 1e-9
    vol = merged["forecast_vol"][live]
    out.update(
        noncash=int(live.sum()),
        cash=int((~live).sum()),
        median_noncash_forecast_vol=float(vol.median()) if vol.numel() else None,
        noncash_under_8pct_vol=int((vol < 0.08).sum()),
        max_admm_correction=float(1 - merged["admm_step_retained"].min()),
    )
    return out


class Study:
    def __init__(self, bars: np.ndarray, forecast: Forecaster):
        self.bars = bars
        self.forecast = forecast
        self.sector = forecast.sector
        self.device = self.sector.device
        self.risk = rolling_risk(torch.as_tensor(bars[..., 3].copy(), dtype=torch.float64, device=self.device))
        self.predictions = {}

    def get_prediction(self, model, training):
        key = (model, training.tobytes())
        if key not in self.predictions:
            fit = self.forecast.predict(self.bars, training, model)
            self.predictions[key] = fit
        return self.predictions[key]

    def paths(self, trial, train, phases: int, *, shadows=False, verify=True):
        model, admm, cadence = trial
        forecasts, _, _ = self.get_prediction(model, train)
        scores = forecasts.to(dtype=torch.float64)
        n, a = scores.shape
        targets = scores.new_zeros((phases, n, a))
        reviews = torch.zeros((phases, n), dtype=torch.bool, device=self.device)
        previous = scores.new_zeros((phases, a))
        collected = []
        for start in range(WARMUP, n - 1, cadence):
            count = min(phases, n - 1 - start)
            rows = torch.arange(start, start + count, device=self.device)
            offsets = torch.arange(count, device=self.device)
            planned, risk = weights(
                scores[rows], _subset(self.risk, rows), self.sector, previous[:count], admm=bool(admm)
            )
            if verify:
                collected.append(risk)
            targets[offsets, rows] = planned
            reviews[offsets, rows] = True
            previous[:count] = planned
            if shadows:
                end = min(start + cadence, n - 1)
                days = torch.arange(start + 1, end, device=self.device)
                if len(days):
                    w, risk = weights(
                        scores[days],
                        _subset(self.risk, days),
                        self.sector,
                        previous[0].expand(len(days), a),
                        admm=bool(admm),
                    )
                    targets[0, days] = w
                    if verify:
                        collected.append(risk)
        return targets, reviews, risk_summary(collected) if verify else {}


def _tape_components(panel, device):
    from bayn_research.validation.portfolio import OpeningReplay

    tape = OpeningReplay(panel.dates, panel.bars)
    return tape, tuple(
        torch.as_tensor(item, device=device) for item in (tape.overnight, tape.intraday, tape.quoted, tape.days)
    )


def _file_prefix_audit(panel, encoded, shocked, study, train, pivot):
    from bayn_research.models.alpha39_sec_gat import assemble

    i, vector, sentiment = shocked
    changed = _shocked_document(panel.docs[i])
    docs = (*panel.docs[:i], changed, *panel.docs[i + 1 :])
    vect, score = encoded.vectors.clone(), encoded.sentiment.clone()
    vect[i], score[i] = vector, sentiment
    other = assemble(
        panel.dates, panel.symbols, panel.sectors, docs, panel.quality, Encoding(vect, score, encoded.anchors, {})
    )
    before = study.forecast
    changed_forecast = Forecaster(other)
    # Refit both the models and features, sharing no fitted state across the shock.
    old_estimate, old_states, _ = study.get_prediction(2, train)
    new_estimate, new_states, _ = changed_forecast.predict(panel.bars, train, 2)
    states = {k: v for k, v in old_states.items() if k < pivot}
    if (
        not states
        or not tensor_bits(changed_forecast.x[:pivot], before.x[:pivot])
        or not tensor_bits(changed_forecast.prior[:pivot], before.prior[:pivot])
        or not tensor_bits(new_estimate[:pivot], old_estimate[:pivot])
        or any(new_states[k] != v for k, v in states.items())
        or tensor_bits(changed_forecast.x[pivot:], before.x[pivot:])
        or tensor_bits(changed_forecast.prior[pivot:], before.prior[pivot:])
    ):
        raise ValueError("future filing shock failed bitwise GAT/feature prefix check or changed no features")
    return {"bitwise": True, "unchanged_refits": len(states), "first_affected_session": str(panel.dates[pivot])}


def _checkpoint(study: Study, train: np.ndarray) -> dict:
    _, hashes, models = study.get_prediction(2, train)
    cut = max(hashes)
    columns = study.forecast.x[cut : cut + min(16, REFIT)]
    edges = study.forecast.prior[cut : cut + min(16, REFIT)]
    with torch.inference_mode():
        before = torch.stack([m(columns, edges) for m in models])
    state = {f"{i}:{k}": v.detach().cpu().numpy() for i, m in enumerate(models) for k, v in m.state_dict().items()}
    np.savez_compressed("checkpoint.npz", cut=cut, seeds=np.asarray(SEEDS), scored=before.cpu().numpy(), **state)
    with np.load("checkpoint.npz", allow_pickle=False) as data, torch.inference_mode():
        reloaded = []
        for i in range(len(SEEDS)):
            model = GAT(columns.shape[-1]).to(study.device).eval()
            model.load_state_dict(
                {k: torch.as_tensor(data[f"{i}:{k}"], device=study.device) for k in model.state_dict()}
            )
            reloaded.append(model(columns, edges))
        if not tensor_bits(torch.stack(reloaded), before) or data["scored"].tobytes() != before.cpu().numpy().tobytes():
            raise ValueError("five-seed CUDA GAT checkpoint parity failed")
    return {
        "sha256": file_sha(Path("checkpoint.npz")),
        "bitwise": True,
        "refit_hashes": {str(k): v for k, v in hashes.items()},
    }


def _surface_sharpe(rows: torch.Tensor) -> list:
    raw = (252**0.5 * rows.mean(dim=-1) / rows.std(dim=-1, correction=1)).cpu().numpy()
    return [[float(value) if np.isfinite(value) else None for value in row] for row in raw]


def _score(panel: Panel, device: torch.device, commit: str) -> None:
    from bayn_research.kernels.opening_batch import replay_cuda

    start, stop = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
    start.record()
    entered = time.monotonic()
    encoded, shock, shock_vector, shock_sentiment = _load_encoding(device)
    feat = assemble(panel.dates, panel.symbols, panel.sectors, panel.docs, panel.quality, encoded)
    study = Study(panel.bars, Forecaster(feat))
    train = np.ones(len(panel.dates), dtype=bool)
    pivot = effective_session(panel.dates, panel.docs[shock].filing)
    audit = _file_prefix_audit(panel, encoded, (shock, shock_vector, shock_sentiment), study, train, pivot)
    checkpoint = _checkpoint(study, train)
    tape, tape_cuda = _tape_components(panel, device)
    scored, traded, averaged, risk, modeled_stale = [], [], [], {}, {}
    for trial in TRIALS:
        allocations, schedule, risk[trial_id(trial)] = study.paths(trial, train, PHASES)
        paths, turnover, borrow, stale = replay_cuda(allocations, schedule, *tape_cuda, COSTS)
        scored.append(paths[0])
        traded.append(turnover[0, COSTS.index(0)])
        averaged.append(paths.mean(dim=0))
        modeled_stale[trial_id(trial)] = int(stale[:, COSTS.index(5)].sum())
        if trial == PRIMARY:
            review = schedule[0].cpu().numpy()
            planned = allocations[0].cpu().numpy()
            true_path = tape.run(
                planned, COSTS, annual_borrow=0.005, long_only=None, rebalance_mask=review, defer_unquoted=True
            )
            comparisons = ((paths, true_path.returns), (turnover, true_path.turnover), (borrow, true_path.borrow))
            for model, reference in comparisons:
                np.testing.assert_allclose(model[0].cpu().numpy(), reference, rtol=1e-9, atol=2e-12)
            if not np.array_equal(stale[0].cpu().numpy(), true_path.stale_holding_days.sum(axis=-1)):
                raise ValueError("GPU quote deferral disagrees with the canonical tape")
            args = {"review": review, "targets": planned[review]}
        print("Finished", trial_id(trial), flush=True)
    phase_returns = torch.stack(averaged)
    tape_returns = torch.stack(scored)
    primary = TRIALS.index(PRIMARY)
    baseline = torch.as_tensor(panel.baseline.mean(axis=1), device=device)
    differential = (0.75 * baseline + 0.25 * phase_returns).log1p() - baseline.log1p()
    boot = bootstrap(differential)
    stop.record()
    stop.synchronize()
    np.savez_compressed(
        "family.npz",
        dates=panel.dates,
        families=np.asarray([trial_id(t) for t in TRIALS]),
        family_0bp=tape_returns[:, COSTS.index(0)].cpu().numpy(),
        daily_turnover=torch.stack(traded).cpu().numpy(),
        primary_costs=tape_returns[primary].cpu().numpy(),
        **args,
    )
    result = {
        "experiment_id": EXPERIMENT,
        "git_commit": commit,
        "input_sha256": panel.digest,
        "device_name": torch.cuda.get_device_name(device),
        "vram_bytes": torch.cuda.get_device_properties(device).total_memory,
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "gpu_stream_seconds": start.elapsed_time(stop) / 1000,
        "scoring_wall_seconds": time.monotonic() - entered,
        "max_date": str(panel.dates[-1]),
        "stocks": len(panel.symbols),
        "sessions": len(panel.dates),
        "sealed_looks": 0,
        "seeds": SEEDS,
        "phase_count": PHASES,
        "cost_bps": COSTS,
        "encoding": json.loads(Path("encoding.json").read_bytes()),
        "checkpoint": checkpoint,
        "filing_shock": audit,
        "risk": risk,
        "phase_stale_holding_sessions": modeled_stale,
        "bootstrap": boot,
        "trial_sharpe": {
            "order": [trial_id(t) for t in TRIALS],
            "base": _surface_sharpe(tape_returns),
            "phase_42": _surface_sharpe(phase_returns),
        },
        "primary_gpu_vs_opening_replay_parity": True,
    }
    json_file(Path("gpu.json"), result)


def _canonical(panel: Panel, device: torch.device, commit: str) -> None:
    from bayn_research.playground import evaluate as canonical
    from bayn_research.playground.dev_pack import DevPack

    encoded, *_ = _load_encoding(device)
    features = assemble(panel.dates, panel.symbols, panel.sectors, panel.docs, panel.quality, encoded)
    forecast = Forecaster(features)
    symbols = tuple(panel.symbols.tolist())
    original = Study(panel.bars, forecast)
    with np.load("family.npz", allow_pickle=False) as d:
        prior = {name: d[name] for name in ("review", "targets")}
    start = time.monotonic()
    trial_hashes = {}

    def builder(trial):
        def build(dates, names, bars, train):
            if not np.array_equal(dates, panel.dates) or names != symbols:
                raise ValueError("canonical evaluator changed the registered calendar or universe")
            is_original = np.array_equal(bars, panel.bars, equal_nan=True)
            model = original if is_original else Study(bars, forecast)
            aims, schedule, _ = model.paths(trial, train, 1, shadows=(trial == PRIMARY and train.all()), verify=False)
            w, m = aims[0].cpu().numpy(), schedule[0].cpu().numpy()
            if is_original and train.all():
                trial_hashes[trial_id(trial)] = hashlib.sha256(w[m].tobytes()).hexdigest()
                if trial == PRIMARY and not (
                    np.array_equal(m, prior["review"]) and np.allclose(w[m], prior["targets"], rtol=1e-10, atol=1e-12)
                ):
                    raise ValueError("canonical CUDA rebuild did not reproduce registered GPU primary checkpoints")
            return w, m

        return build

    pack = DevPack(Path("study.zip"), panel.digest, {"kind": "archive", "max_date": CANONICAL_DEV_CUTOFF})

    def daily(supplied):
        if supplied != pack:
            raise ValueError("canonical pack does not match the verified stock-only archive")
        return panel.daily()

    # Same evaluator as 'bayn-playground evaluate --defer-unquoted'. Its normal CLI pack loader
    # requires actual crypto data; scope the stock-only projection to this invocation.
    with patch.object(canonical, "load_daily", daily):
        result = canonical.evaluate(
            pack,
            {trial_id(t): builder(t) for t in TRIALS},
            selected=trial_id(PRIMARY),
            experiment_id=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            git_commit=commit,
            strategy_sha256=file_sha(Path(__file__)),
            phase_period=63,
            cpcv_test_groups=3,
            defer_unquoted=True,
        )
    if not result["dev_gates"]["causality"]:
        raise ValueError("canonical price shock failed a bitwise prefix rebuild")
    result["alpha39_cuda"] = {
        "canonical_wall_seconds": time.monotonic() - start,
        "device": torch.cuda.get_device_name(device),
        "checkpoint_sha256": file_sha(Path("checkpoint.npz")),
        "scheduled_target_sha256": trial_hashes,
        "sealed_looks": 0,
        "registered_phase_count": PHASES,
    }
    json_file(Path("canonical.json"), result)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("encode", "score", "canonical"))
    parser.add_argument("digest")
    parser.add_argument("commit")
    args = parser.parse_args()
    panel = read_pack(Path("study.zip"), args.digest)
    device = require_cuda()
    if args.phase == "encode":
        _encode(panel, device)
    elif args.phase == "score":
        _score(panel, device, args.commit)
    else:
        _canonical(panel, device, args.commit)
    print(f"ALPHA-39 {args.phase} complete on {torch.cuda.get_device_name(device)}")


if __name__ == "__main__":
    main()
