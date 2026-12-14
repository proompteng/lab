"""Admission and close-known feature construction for the ALPHA-63 development tape."""

from dataclasses import dataclass
from datetime import date
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS, check_sessions
from bayn_research.data.alpha44 import Panel, quarters, snapshots
from bayn_research.kernels.xbrl_factor_ops import load_company_facts
from bayn_research.models.alpha42_features import lag, leave_one_out, loadings, rolling_mean, rolling_vol
from bayn_research.models.alpha54_sleeve4 import quarterly_deltas
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.studies.alpha63.alpha63_protocol import ETFS, FIRST_FEATURE, HORIZONS

SPY, SHY = ETFS.index("SPY"), ETFS.index("SHY")
FILING_WIDTH = 9


@dataclass(frozen=True)
class Inputs:
    dates: np.ndarray
    stocks: np.ndarray
    etfs: np.ndarray
    baseline: np.ndarray
    filings: tuple[dict, ...]

    def quality(self, pivot=None):
        cut = date.fromisoformat(self.dates[pivot] if pivot is not None else DEV_END)
        rng = np.random.default_rng(6300)
        return np.stack(
            [
                snapshots(
                    self.dates,
                    entities,
                    cut,
                    1 if pivot is None else rng.uniform(0.25, 3.5),
                    evaluate=filing_features,
                    width=FILING_WIDTH,
                )
                for entities in self.filings
            ],
            axis=1,
        )

    def peer_panel(self, quality) -> Panel:
        return Panel(
            self.dates,
            self.stocks,
            self.etfs[:, SPY],
            self.etfs[:, SHY],
            self.baseline,
            quality[..., :5],
            quality[..., :5],
        )


def filing_features(book, end):
    return (*quarters(book, end), *quarterly_deltas(book, end)[:4])


def load_market(path, digest):
    if sha256_file(path) != digest:
        raise ValueError("ALPHA-63 daily panel digest mismatch")
    with np.load(path, allow_pickle=False) as raw:
        if set(raw.files) != {"dates", "symbols", "bars", "baseline"}:
            raise ValueError("unexpected ALPHA-63 daily input members")
        dates = raw["dates"]
        check_sessions(dates)
        if tuple(raw["symbols"]) != (*STOCKS, *ETFS):
            raise ValueError("ALPHA-63 admits only the registered equity and non-crypto ETF roster")
        bars, baseline = raw["bars"], raw["baseline"]
    shape = (len(dates), len(STOCKS) + len(ETFS), 6)
    if bars.shape != shape or baseline.shape != (len(dates), 2):
        raise ValueError("daily panel axes differ from the registered calendar and roster")
    present = np.isfinite(bars)
    quoted = bars[present[..., 0]]
    if (
        bars.dtype != np.float64
        or np.isinf(bars).any()
        or not (present == present[..., :1]).all()
        or (quoted[:, [0, 1, 2, 3, 5]] <= 0).any()
        or (quoted[:, 4] < 0).any()
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or not present[:, [len(STOCKS) + SPY, len(STOCKS) + SHY]].all()
        or present[(dates >= "2020-03-31") & (dates <= "2020-04-03"), STOCKS.index("RTX"), 0].any()
    ):
        raise ValueError("invalid equity/ETF quotes, reference paths or RTX merger gap")
    return dates, bars, baseline


def load_inputs(root: Path, binding: dict) -> Inputs:
    from io import BytesIO
    from zipfile import ZipFile

    dates, bars, baseline = load_market(root / "panel.npz", binding["panel_sha256"])
    raw = (root / "filings.zip").read_bytes()
    from hashlib import sha256

    if sha256(raw).hexdigest() != binding["filings_sha256"] or set(binding["facts_sha256"]) != set(STOCKS):
        raise ValueError("ALPHA-63 point-in-time filing reference is unbound")
    filings = []
    with ZipFile(BytesIO(raw)) as archive:
        if archive.namelist() != [f"{symbol}.json.gz" for symbol in STOCKS]:
            raise ValueError("unexpected ALPHA-63 filing members")
        scratch = root / "filings"
        scratch.mkdir(exist_ok=True)
        for symbol in STOCKS:
            name = f"{symbol}.json.gz"
            content = archive.read(name)
            if sha256(content).hexdigest() != binding["facts_sha256"][symbol]:
                raise ValueError(f"unbound original SEC filings for {symbol}")
            path = scratch / name
            path.write_bytes(content)
            entities = load_company_facts(path)
            facts = [fact for rows in entities.values() for fact in rows]
            if not facts or any(fact.end > fact.filed or fact.filed.isoformat() > DEV_END for fact in facts):
                raise ValueError(f"{symbol}: empty or post-cutoff SEC vintage")
            filings.append(entities)
    return Inputs(dates, bars[:, : len(STOCKS)], bars[:, len(STOCKS) :], baseline, tuple(filings))


@dataclass(frozen=True)
class FeatureRows:
    values: np.ndarray
    macro: np.ndarray
    regime: np.ndarray
    available: np.ndarray
    spy_beta: np.ndarray
    macro_beta: np.ndarray
    returns: np.ndarray


def features(inputs: Inputs, quality, *, start=FIRST_FEATURE) -> FeatureRows:
    from bayn_research.models.alpha58_macro_orthogonal import trailing_macro_beta

    op, _, _, close, volume, vwap = np.moveaxis(inputs.stocks, 2, 0)
    log_close, log_open = np.log(close), np.log(op)
    etf_log = np.log(inputs.etfs[..., 3])
    etf_daily = etf_log - lag(etf_log)
    daily = log_close - lag(log_close)
    simple = close / lag(close) - 1
    residual, beta = loadings(daily, etf_daily[:, SPY, None], leave_one_out(daily))
    available = np.isfinite(daily) & np.isfinite(beta)
    available[:start] = False
    macro_beta = trailing_macro_beta(simple, inputs.baseline[:, 1], available)
    overnight, intraday = log_open - lag(log_close), log_close - log_open
    values = np.stack(
        (
            *(log_close - lag(log_close, h) for h in HORIZONS),
            *(r if h == 1 else rolling_mean(r, h) * h for h in HORIZONS for r in (overnight, intraday)),
            np.log(close / vwap),
            rolling_mean(np.log(close / vwap), 21),
            *(np.sqrt(rolling_mean(np.maximum(sign * daily, 0) ** 2, 63)) for sign in (1, -1)),
            rolling_mean(np.abs(simple) / np.maximum(close * volume, 1), 21),
            beta,
            rolling_vol(residual, 63),
            macro_beta,
            *np.moveaxis(quality, -1, 0),
        ),
        axis=-1,
    )
    finite = available[..., None] & np.isfinite(values)
    count = finite.sum(axis=1, keepdims=True).clip(min=1)
    mean = np.where(finite, values, 0).sum(axis=1, keepdims=True) / count
    centered = np.where(finite, values - mean, 0)
    deviation = np.sqrt((centered**2).sum(axis=1, keepdims=True) / count)
    values = np.concatenate(((centered / deviation.clip(min=1e-12)).clip(-5, 5), finite), axis=-1)

    valid = np.isfinite(simple)
    count = valid.sum(axis=1).clip(min=1)
    mean = np.where(valid, simple, 0).sum(axis=1) / count
    dispersion = np.sqrt((np.where(valid, simple - mean[:, None], 0) ** 2).sum(axis=1) / count)
    regime = np.stack((rolling_vol(etf_daily[:, SPY], 21), dispersion, rolling_mean(dispersion, 21)), axis=-1)
    macro = np.column_stack(
        (
            10 * (etf_log - lag(etf_log, 5)),
            5 * (etf_log - lag(etf_log, 21)),
            40 * rolling_vol(etf_daily, 21),
            40 * regime,
        )
    )
    macro_finite = np.isfinite(macro)
    macro = np.concatenate((np.where(macro_finite, macro, 0).clip(-8, 8), macro_finite), axis=-1)
    regime = np.where(np.isfinite(regime), 40 * regime, 0).clip(0, 8)
    return FeatureRows(
        values.astype(np.float32),
        macro.astype(np.float32),
        regime.astype(np.float32),
        available,
        beta,
        macro_beta,
        daily,
    )
