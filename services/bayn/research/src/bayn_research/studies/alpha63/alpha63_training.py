"""Deterministic, embargoed expanding fits and close-known CUDA forecasts."""

import hashlib
import math
from time import monotonic

import numpy as np
import torch
from numpy.lib.stride_tricks import sliding_window_view
from scipy.stats import rankdata

from bayn_research.experiments.alpha50_protocol import PRIMARY_INDEX as PEER_PRIMARY
from bayn_research.models import alpha50_structure, alpha58_macro_orthogonal
from bayn_research.models.alpha42_features import VOL_WINDOW
from bayn_research.models.alpha44_book import sector_matrix
from bayn_research.models.alpha49_tranches import Experts
from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalRisk
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.studies.alpha63.alpha63_distribution import (
    DistributionPolicy,
    certainty_equivalent,
    distribution_loss,
    growth_loss,
    quantile_rule,
    rank_penalty,
    sized,
)
from bayn_research.studies.alpha63.alpha63_inputs import features
from bayn_research.studies.alpha63.alpha63_protocol import (
    BATCH,
    CADENCE,
    EMA_DECAY,
    FIRST_FEATURE,
    GRADIENT_CLIP,
    LEARNING_RATE,
    MIN_MATURITY_GAP,
    PRIMARY,
    REFIT_SESSIONS,
    SEEDS,
    TRAJECTORY,
    TRANCHES,
    WARMUP,
    WEIGHT_DECAY,
)

HOLD = (TRAJECTORY - 1) * CADENCE + CADENCE + 1  # inclusive last opening mark
PREDICT_BATCH = 16
MIN_STARTS = 8


def fit_mask(review_train):
    # The start of the review is not privileged: labels bridging the warmup and
    # first reviewed group are not in either admitted sample.
    return np.r_[np.ones(WARMUP - MIN_MATURITY_GAP, dtype=bool), np.zeros(MIN_MATURITY_GAP, dtype=bool), review_train]


def eligible_starts(available, bars):
    """Exclude trajectories whose actually eligible names lack an interval mark."""
    quoted = np.isfinite(bars[..., [0, 3]]).all(axis=-1)
    windows = sliding_window_view(quoted[1:], CADENCE + 1, axis=0).all(axis=-1)
    bad = (available[: len(windows)] & ~windows).any(axis=-1)
    valid = ~bad & available[: len(windows)].any(axis=-1)
    length = len(bars) - HOLD
    starts = np.arange(FIRST_FEATURE, length)
    offsets = np.arange(TRAJECTORY) * CADENCE
    return starts[valid[starts[:, None] + offsets].all(axis=1)]


def plan(admitted, starts, stop):
    for start in range(WARMUP, stop, REFIT_SESSIONS):
        # The last label/mark, not its decision index, must mature before the gap.
        past = starts[starts + HOLD < start - MIN_MATURITY_GAP]
        permitted = sliding_window_view(admitted, HOLD + 1).all(axis=-1)
        past = past[permitted[past]]
        if len(past) < MIN_STARTS:
            raise ValueError(f"insufficient expanding fit population at session index {start}")
        yield start, min(start + REFIT_SESSIONS, stop), past


def enumerate_plans(review_masks, available, bars):
    starts = eligible_starts(available, bars)
    return tuple(tuple(plan(fit_mask(fit), starts, len(bars))) for fit in review_masks)


def windows(sample):
    return sample[:, None] + CADENCE * np.arange(TRAJECTORY)


def fit_days(starts, seed, steps, batch):
    rng = np.random.default_rng(seed)
    return np.stack([windows(rng.choice(starts, size=batch, replace=False)) for _ in range(steps)])


def fit_key(label, starts, *, source="original", pivot=None, peer_key=""):
    source = source if pivot is not None and starts[-1] + HOLD >= pivot else "original"
    return label, source, starts.tobytes(), peer_key


def risk_rows(rows, day, sectors, device):
    j = torch.as_tensor(day, device=device)
    valid, spy, macro, history, diag = rows
    return MacroOrthogonalRisk(valid[j], spy[j], macro[j], history[j], diag[j], sectors)


class DeviceRows:
    def __init__(self, inputs, quality, device):
        self.inputs, self.device = inputs, device
        self.features = f = features(inputs, quality)
        self.starts = eligible_starts(f.available, inputs.stocks)
        self.sectors = sector_matrix(device)
        history = np.zeros((len(f.values), VOL_WINDOW, f.values.shape[1]), dtype=np.float64)
        history[VOL_WINDOW - 1 :] = np.moveaxis(
            sliding_window_view(np.nan_to_num(f.returns, nan=0.0), VOL_WINDOW, axis=0), -1, 1
        )
        diagonal = history.std(axis=1).clip(min=1e-4)

        def put(*values):
            return tuple(torch.as_tensor(v, device=device) for v in values)

        self.stock, self.macro, self.regime, self.available = put(f.values, f.macro, f.regime, f.available)
        self.risk = put(f.available, f.spy_beta, f.macro_beta, history, diagonal)
        marks = inputs.stocks[..., [0, 3]]
        shifted = np.minimum(np.arange(len(marks))[:, None] + 1 + np.arange(CADENCE + 1), len(marks) - 1)
        prices = marks[shifted]
        base = prices[:, :1, :, 0]

        def ratios(x):
            return np.divide(x, base, out=np.ones_like(x), where=np.isfinite(x) & np.isfinite(base))

        calendar = inputs.dates.astype("datetime64[D]").astype(np.int64)
        self.opens, self.closes, self.gaps = put(
            ratios(prices[:, 1:, :, 0]), ratios(prices[:, :-1, :, 1]), np.diff(calendar[shifted], axis=1)
        )
        self.label = (self.opens[:, -1] - 1).float()
        self.label_observed = put(np.isfinite(prices[:, 0, :, 0]) & np.isfinite(prices[:, -1, :, 0]))[0]

    def projection(self, days):
        return risk_rows(self.risk, days, self.sectors, self.device)

    def predict(self, model, day, amp):
        with torch.autocast("cuda", dtype=amp):
            return model(self.stock[day], self.macro[day], self.regime[day], self.available[day])


class PeerRanks:
    """Use the existing CUDA experts under the same CPCV mask and lag their K4 signals one decision."""

    def __init__(self, inputs, quality, device):
        panel = inputs.peer_panel(quality)
        self.experts = Experts(panel, device)
        self.quality = self.experts.quality(quality[..., :5])
        first_risk = self.experts.risk
        self.macro_risk = alpha58_macro_orthogonal.macro_risk(
            panel,
            self.experts.bank.available.cpu().numpy(),
            torch.as_tensor(self.experts.spy_beta, device=device),
            first_risk.history,
            first_risk.diagonal,
            sector_matrix(device),
        )

    def build(self, fit):
        price, _ = self.experts.price(fit)
        first = alpha50_structure.targets(price, self.quality, self.experts.risk)[:, PEER_PRIMARY]
        second = alpha58_macro_orthogonal.targets(price, self.quality, self.macro_risk)[:, PEER_PRIMARY]
        books = torch.stack((first, second), dim=1).cpu().numpy()
        active = books != 0
        ranks = rankdata(np.where(active, books, np.nan), axis=-1, method="average", nan_policy="omit")
        ranks = np.where(active, ranks - (active.sum(axis=-1, keepdims=True) + 1) / 2, 0).astype(np.float32)
        # Dates before the incumbents' first possible trailing decision carry no penalty.
        return np.pad(ranks[:-CADENCE], ((WARMUP + CADENCE, 0), (0, 0), (0, 0)))


def tranche_book(q, coefficients, rows, days, *, training):
    """Project each tranche at its own close and the blend on the current basis."""
    count = len(days)
    review_length = len(rows.inputs.dates) - WARMUP
    if not training and count < review_length:
        # cuBLAS can select different reductions for a shorter book. Replay the
        # full dispatch shape with the last admitted row, not future inputs.
        padded = np.minimum(np.arange(review_length), count - 1)
        days, q, coefficients = days[padded], q[padded], coefficients[padded]
    risk = rows.projection(days.ravel())
    q = q.reshape(-1, q.shape[-2], q.shape[-1])
    tranches = sized(certainty_equivalent(q), risk, differentiable=training)
    if training:
        tranches = tranches.view(*days.shape, -1)
        history = tranches.unfold(1, TRANCHES, 1).flip(-1)
        blend = (history * coefficients[:, TRANCHES - 1 :, None, :]).sum(dim=-1)
        current = rows.projection(days[:, TRANCHES - 1 :].ravel())
    else:
        tranches = torch.nn.functional.pad(tranches, (0, 0, (TRANCHES - 1) * CADENCE, 0))
        history = torch.stack(
            [
                tranches[(TRANCHES - 1 - k) * CADENCE : (TRANCHES - 1 - k) * CADENCE + len(days)]
                for k in range(TRANCHES)
            ],
            dim=-1,
        )
        blend = (history * coefficients[:, None, :]).sum(dim=-1)
        current = risk
    return sized(blend.flatten(end_dim=-2), current, differentiable=training).reshape(blend.shape)[:count]


class Trainer:
    def __init__(self, scratch, device, precision):
        if device.type != "cuda" or not torch.cuda.is_available() or torch.version.cuda is None:
            raise ValueError("ALPHA-63 training requires NVIDIA CUDA; CPU fallback is forbidden")
        self.scratch = scratch
        self.device = device
        self.precision = precision
        self.batch = BATCH
        self.quantile_rule = quantile_rule(device)
        self.fees = torch.tensor([0.0005], dtype=torch.float64, device=device)
        self.refs = {}
        self.forecasts = {}
        self.steps = 0
        self.optimizer_updates = 0
        self.runtime_seconds = 0.0
        self.cuda_seconds = 0.0
        self.busy = False
        self.fit_details = []
        scratch.mkdir()

    def new_model(self, rows, label, seed):
        torch.manual_seed(seed)
        return DistributionPolicy(rows.stock.shape[-1] // 2, rows.macro.shape[-1], label == PRIMARY).to(self.device)

    def objective(self, model, rows, day, ranks):
        flat = day.ravel()
        q, weights = rows.predict(model, flat, self.precision)
        quantile = distribution_loss(
            q, rows.label[flat], rows.label_observed[flat] & rows.available[flat], self.quantile_rule
        )
        w = tranche_book(q, weights.reshape(*day.shape, TRANCHES), rows, day, training=True)
        current = day[:, TRANCHES - 1 :]
        growth = growth_loss(w, rows.opens[current], rows.closes[current], rows.gaps[current], self.fees)
        loss = quantile + 2 * growth
        if ranks is not None:
            loss = loss + 0.02 * rank_penalty(
                w.flatten(0, 1),
                ranks[current].flatten(0, 1),
                rows.available[current].flatten(0, 1),
            )
        return loss

    def fit(self, rows, label, seed, starts, steps, ranks=None, *, benchmark=False):
        if steps <= 0:
            raise ValueError("expanding fit requires a positive step budget")
        model = self.new_model(rows, label, seed)
        days = torch.as_tensor(fit_days(starts, seed, steps, self.batch), device=self.device)
        optimizer = torch.optim.AdamW(model.parameters(), lr=LEARNING_RATE, weight_decay=WEIGHT_DECAY, fused=True)
        scaler = torch.amp.GradScaler("cuda", enabled=self.precision == torch.float16, init_scale=512)
        parameters = list(model.parameters())
        ema = [p.detach().clone() for p in parameters]
        finite = torch.ones((), dtype=torch.bool, device=self.device)
        warm = max(1, steps // 10)
        start_event, stop_event = (torch.cuda.Event(enable_timing=True) for _ in range(2))
        self.busy = True
        started = monotonic()
        start_event.record()
        try:
            for i, day in enumerate(days):
                optimizer.param_groups[0]["lr"] = LEARNING_RATE * (
                    (i + 1) / warm if i < warm else (1 + math.cos(math.pi * (i - warm) / (steps - warm))) / 2
                )
                optimizer.zero_grad(set_to_none=True)
                loss = self.objective(model, rows, day, ranks)
                scaler.scale(loss).backward()
                scaler.unscale_(optimizer)
                norm = torch.nn.utils.clip_grad_norm_(parameters, GRADIENT_CLIP)
                # Accumulate checks on device. A scalar check per step stalls the stream.
                finite &= torch.isfinite(loss.detach())
                if not scaler.is_enabled():
                    finite &= torch.isfinite(norm)
                scaler.step(optimizer)
                scaler.update()
                torch._foreach_lerp_(ema, [p.detach() for p in parameters], 1 - EMA_DECAY)
            stop_event.record()
            stop_event.synchronize()
        finally:
            self.busy = False
        seconds = monotonic() - started
        if not (finite & torch.stack([p.isfinite().all() for p in ema]).all()):
            raise ValueError("nonfinite ALPHA-63 optimizer state or loss")
        updates = int(optimizer.state[parameters[0]]["step"].item())
        if not 0 < updates <= steps:
            raise ValueError("ALPHA-63 fit did not perform any finite optimizer update")
        if benchmark:
            return seconds
        self.runtime_seconds += seconds
        self.cuda_seconds += start_event.elapsed_time(stop_event) / 1000
        self.steps += steps
        self.optimizer_updates += updates
        state = {name: value.cpu() for (name, _), value in zip(model.named_parameters(), ema, strict=True)}
        return state

    @torch.no_grad()
    def forecast(self, model, rows, start, stop):
        q, coeff = [], []
        for i in range(start, stop, PREDICT_BATCH):
            # Fix the dispatch shape without reading beyond the admitted prefix.
            day = np.minimum(i + np.arange(PREDICT_BATCH), stop - 1)
            result, decay = rows.predict(model, day, self.precision)
            size = min(PREDICT_BATCH, stop - i)
            q.append(result[:size])
            coeff.append(decay[:size])
        return torch.cat(q), torch.cat(coeff)

    def checkpoints(self, rows, starts, steps, ranks, key):
        label, fit_source, _, peer_key = key
        stored = self.refs.get(key)
        if stored is None:
            stored = []
            for seed in SEEDS:
                state = self.fit(rows, label, seed, starts, steps, ranks)
                path = self.scratch / f"{len(self.refs)}-{seed}.pt"
                torch.save(state, path)
                stored.append(path)
            self.refs[key] = stored
            self.fit_details.append(
                {
                    "arm": label,
                    "source": fit_source,
                    "eligible_starts": len(starts),
                    "last_mature_label_index": int(starts[-1] + HOLD),
                    "fit_starts_sha256": hashlib.sha256(starts.tobytes()).hexdigest(),
                    "peer_prefix_sha256": peer_key or None,
                    "checkpoint_sha256": [sha256_file(p) for p in stored],
                }
            )
        return stored

    def segment(
        self, rows, label, start, stop, starts, steps, *, source="original", pivot=None, ranks=None, peer_key=""
    ):
        key = fit_key(label, starts, source=source, pivot=pivot, peer_key=peer_key)
        if (cache := self.forecasts.get((key, start, stop))) and source == "original":
            return cache
        stored = self.checkpoints(rows, starts, steps, ranks, key)
        q_sum, a_sum = None, None
        for seed, path in zip(SEEDS, stored, strict=True):
            model = self.new_model(rows, label, seed)
            model.load_state_dict(torch.load(path, map_location=self.device, weights_only=True))
            model.eval()
            quantiles, decay = self.forecast(model, rows, start, stop)
            if not (torch.diff(quantiles, dim=-1) > 0).all():
                raise ValueError("quantile head crossed or produced nonfinite output")
            q_sum = quantiles if q_sum is None else q_sum + quantiles
            a_sum = decay if a_sum is None else a_sum + decay
        result = (q_sum / len(SEEDS), a_sum / len(SEEDS))
        if source == "original":
            self.forecasts[key, start, stop] = result
        return result

    @torch.no_grad()
    def measure(self, rows, label):
        return sum(p.numel() for p in self.new_model(rows, label, SEEDS[0]).parameters())
