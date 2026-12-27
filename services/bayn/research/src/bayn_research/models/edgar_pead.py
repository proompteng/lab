"""Event-Verified SEC EDGAR PEAD + Survivor-Neutral Earnings Announcement Premium (EAP).

Implements strictly causal (zero-lookahead) PyTorch GPU + NumPy CPU kernels for ALPHA-15:
  1. SEC EDGAR `8-K` (Item 2.02) and `10-Q`/`10-K` acceptance timestamp -> trading session
     alignment in `America/New_York` (`>= 16:00 ET` maps strictly to the next session).
  2. Strictly causal quarterly earnings cadence & Frazzini-Lamont (2007) pre-earnings
     announcement windows using only observed filings `<= t` (zero future date leakage).
  3. Fast batched PyTorch/CUDA (and NumPy CPU fallback) rolling PCA residualization,
     trailing residual z-scores, and abnormal volume ratios.
  4. Survivor-neutral stock-vs-stock L/S (dollar-neutral + PCA/sector-neutral) portfolio
     builders for Event-Verified PEAD, non-earnings ablation, EAP, and Garleanu-Pedersen
     turnover-controlled multi-horizon blends.
"""

from __future__ import annotations

import bisect
import datetime as dt
import itertools
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.kernels.gpu_ops import (
    garman_klass_vol,
    neutralize_weights,
    resolve_device,
)

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

_ET = ZoneInfo("America/New_York")
_UTC = dt.UTC

DEFAULT_CLOSE_CUTOFF_ET: tuple[int, int] = (16, 0)
DEFAULT_EARLY_CLOSE_CUTOFF_ET: tuple[int, int] = (13, 0)
DEFAULT_BORROW_RATE: float = 0.005  # 50 bp/yr short borrow


def _is_standard_nyse_early_close(iso_date: str) -> bool:
    """Return True for standard NYSE 13:00 ET half-days (Jul 3 Mon-Thu, Black Friday, Dec 24 Mon-Thu)."""
    try:
        d = dt.date.fromisoformat(iso_date)
    except ValueError:
        return False
    wd = d.weekday()  # Mon=0 .. Sun=6
    if d.month == 7 and d.day == 3 and wd < 4:
        return True
    if d.month == 12 and d.day == 24 and wd < 4:
        return True
    # Day after 4th Thursday of November (always a Friday in Nov 23..29)
    return d.month == 11 and wd == 4 and 23 <= d.day <= 29


def _resolve_session_close_cutoff(
    iso_date: str,
    close_cutoff_hm: tuple[int, int],
    session_close_cutoffs_et: Mapping[str, tuple[int, int]] | None,
    use_default_early_closes: bool,
) -> tuple[int, int]:
    if session_close_cutoffs_et is not None and iso_date in session_close_cutoffs_et:
        return session_close_cutoffs_et[iso_date]
    if use_default_early_closes and _is_standard_nyse_early_close(iso_date):
        return min(close_cutoff_hm, DEFAULT_EARLY_CLOSE_CUTOFF_ET)
    return close_cutoff_hm


EventFilterMode = Literal["all", "edgar_all", "edgar_8k202", "non_earnings"]
ScoringMode = Literal["equal_dollar", "z_magnitude", "z_vol_scaled", "sign_inv_vol"]
DecayMode = Literal["boxcar", "linear", "exp"]
NeutralizationMode = Literal["equal_dollar_ls", "pca_neutral_ls", "sector_pca_neutral_ls"]
EapMethod = Literal["prior_year_364", "prior_year_365", "rolling_cadence", "hybrid"]


@dataclass(frozen=True)
class EdgarAlignedPanel:
    """Strictly causal SEC EDGAR earnings filing alignment onto `(T, A)` trading sessions."""

    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    is_8k_202: np.ndarray  # (T, A) bool
    is_10qk: np.ndarray  # (T, A) bool
    is_earnings_filing: np.ndarray  # (T, A) bool (8-K 2.02 or 10-Q/10-K)
    episode_dates_by_symbol: dict[str, tuple[str, ...]]  # causal effective dates (incl. pre-sample)
    cutoff_date: str | None


@dataclass(frozen=True)
class CausalEapWindows:
    """Strictly causal Frazzini-Lamont pre-earnings announcement windows (zero lookahead)."""

    busdays_to_expected: np.ndarray  # (T, A) float64, NaN when recently reported or no history
    days_since_last_episode: np.ndarray  # (T, A) float64, NaN before first observed episode
    method: str


@dataclass(frozen=True)
class PcaShockFeatures:
    """Strictly causal rolling PCA residuals, factor loadings, residual z-scores, and rel-volume."""

    residuals: np.ndarray  # (T, A) float64
    loadings: np.ndarray  # (T, A, K) float64
    resid_z: np.ndarray  # (T, A) float64 (denominator strictly trailing [t-z_win .. t-1])
    rel_vol: np.ndarray  # (T, A) float64 (denominator strictly trailing [t-v_win .. t-1])
    gk_vol: np.ndarray | None = None  # (T, A) float64 optional annualized GK vol


@dataclass(frozen=True)
class PeadConfig:
    """Parameterized configuration for Event-Verified PEAD stock-vs-stock L/S construction."""

    event_filter: EventFilterMode = "edgar_all"
    z_threshold: float = 3.5
    rel_vol_min: float = 2.5
    hold_days: int = 15
    edgar_post_lag: int = 1  # filing effective session in [t - edgar_post_lag .. t]
    edgar_confirm_lag: int = 1  # allow shock at t - lag confirmed by filing at t (strictly causal)
    scoring: ScoringMode = "equal_dollar"
    z_cap: float = 6.0
    decay: DecayMode = "boxcar"
    exp_half_life: float = 7.0
    neutralization: NeutralizationMode = "equal_dollar_ls"
    gross_leverage: float = 1.0
    min_side_breadth: int = 2
    min_active_breadth: int = 4
    max_single_weight: float = 0.25


def parse_edgar_acceptance_et(
    acceptance_datetime: str | None,
    filing_date: str,
    *,
    close_cutoff_hm: tuple[int, int] = DEFAULT_CLOSE_CUTOFF_ET,
    session_close_cutoffs_et: Mapping[str, tuple[int, int]] | None = None,
    use_default_early_closes: bool = True,
) -> tuple[str, bool]:
    """Convert an SEC EDGAR `acceptanceDateTime` to `(et_iso_date, is_after_close)`.

    - ISO-8601 UTC timestamps (e.g., `2023-11-02T20:30:45.000Z`) are converted to
      `America/New_York` handling EST/EDT transitions exactly.
    - Legacy 14-digit EDGAR timestamps (`YYYYMMDDHHMMSS`) are parsed as `America/New_York`.
    - Per-session close overrides (`session_close_cutoffs_et`) and standard NYSE 13:00 ET
      early-close sessions are honored so filings accepted after an early close roll to the
      next trading session without lookahead.
    - Missing or unparseable timestamps conservatively return `(filing_date, True)`
      (after-close) so intraday availability is never assumed without proof.
    """
    raw = (acceptance_datetime or "").strip()
    if raw:
        parsed_et: dt.datetime | None = None
        if raw.endswith("Z") or ("T" in raw and ("+" in raw[10:] or "-" in raw[10:])):
            iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
            try:
                parsed = dt.datetime.fromisoformat(iso)
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=_UTC)
                parsed_et = parsed.astimezone(_ET)
            except ValueError:
                parsed_et = None
        elif len(raw) == 14 and raw.isdigit():
            try:
                parsed_et = dt.datetime(
                    int(raw[0:4]),
                    int(raw[4:6]),
                    int(raw[6:8]),
                    int(raw[8:10]),
                    int(raw[10:12]),
                    int(raw[12:14]),
                    tzinfo=_ET,
                )
            except ValueError:
                parsed_et = None
        elif "T" in raw:
            try:
                parsed = dt.datetime.fromisoformat(raw)
                parsed_et = parsed.replace(tzinfo=_UTC).astimezone(_ET)
            except ValueError:
                parsed_et = None

        if parsed_et is not None:
            et_date = parsed_et.date().isoformat()
            cutoff_h, cutoff_m = _resolve_session_close_cutoff(
                et_date, close_cutoff_hm, session_close_cutoffs_et, use_default_early_closes
            )
            is_after_close = (parsed_et.hour, parsed_et.minute, parsed_et.second) >= (cutoff_h, cutoff_m, 0)
            return et_date, is_after_close

    # Conservative fallback: treat unknown acceptance time as after regular close
    return filing_date.strip(), True


def _effective_session_date(
    et_date: str,
    is_after_close: bool,
    dates_sorted: Sequence[str],
    date_to_idx: Mapping[str, int],
) -> tuple[int | None, str]:
    """Map an ET filing `(date, is_after_close)` to `(session_idx_or_None, effective_iso_date)`.

    Returns `(idx, dates_sorted[idx])` when the effective session falls within `dates_sorted`.
    For pre-sample dates `< dates_sorted[0]`, returns `(None, eff_cal_date)` so pre-sample
    history can seed causal quarterly cadence without leaking post-sample data.
    For dates strictly after `dates_sorted[-1]`, returns `(None, "")`.
    """
    if not dates_sorted:
        return None, ""
    if et_date < dates_sorted[0]:
        if is_after_close:
            d_obj = dt.date.fromisoformat(et_date) + dt.timedelta(days=1)
            while d_obj.weekday() >= 5:
                d_obj += dt.timedelta(days=1)
            eff = d_obj.isoformat()
            if eff >= dates_sorted[0]:
                idx = bisect.bisect_left(dates_sorted, eff)
                if idx < len(dates_sorted):
                    return idx, dates_sorted[idx]
                return None, ""
            return None, eff
        return None, et_date

    if et_date in date_to_idx:
        idx = date_to_idx[et_date]
        if is_after_close:
            next_idx = idx + 1
            if next_idx < len(dates_sorted):
                return next_idx, dates_sorted[next_idx]
            return None, ""
        return idx, dates_sorted[idx]

    # Non-trading calendar day (weekend/holiday) -> next trading session strictly after et_date
    idx = bisect.bisect_right(dates_sorted, et_date)
    if idx < len(dates_sorted):
        return idx, dates_sorted[idx]
    return None, ""


def _collapse_quarterly_episodes(
    dated_events: Sequence[tuple[str, bool]],
    min_gap_days: int = 45,
) -> tuple[str, ...]:
    """Collapse raw `(effective_date, is_8k_202)` filings into one canonical date per quarter.

    Processes events strictly in chronological order so adding future events never alters
    earlier episode dates (bitwise causal!).
    """
    if not dated_events:
        return ()
    # Sort chronologically; on identical date prefer 8-K 2.02 first
    ordered = sorted(dated_events, key=lambda pair: (pair[0], 0 if pair[1] else 1))
    episodes: list[str] = []
    last_date_obj: dt.date | None = None
    for iso_date, _is_8k in ordered:
        d_obj = dt.date.fromisoformat(iso_date)
        if last_date_obj is None or (d_obj - last_date_obj).days >= min_gap_days:
            episodes.append(iso_date)
            last_date_obj = d_obj
    return tuple(episodes)


def align_edgar_filings_to_sessions(
    dates: Sequence[str],
    symbols: Sequence[str],
    filings_by_symbol: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    close_cutoff_hm: tuple[int, int] = DEFAULT_CLOSE_CUTOFF_ET,
    session_close_cutoffs_et: Mapping[str, tuple[int, int]] | None = None,
    use_default_early_closes: bool = True,
    cutoff_date: str | None = None,
    episode_min_gap_days: int = 45,
) -> EdgarAlignedPanel:
    """Align raw SEC EDGAR `8-K` (Item `2.02`) and `10-Q`/`10-K` filings to trading sessions.

    Strictly causal:
      - Filings accepted at or after the session's ET close cutoff (`session_close_cutoffs_et[date]`,
        `13:00 ET` on standard NYSE early-close half-days, or `close_cutoff_hm` default `16:00 ET`)
        map to the next trading session.
      - Any filing with raw `filingDate > cutoff_date` or effective session `> cutoff_date`
        is excluded before populating matrices or episode lists.
    """
    clean_dates = tuple(str(d) for d in dates)
    clean_symbols = tuple(str(s) for s in symbols)
    if not clean_dates:
        raise ValueError("dates must be non-empty")
    for prev, curr in itertools.pairwise(clean_dates):
        if curr <= prev:
            raise ValueError(f"dates must be strictly increasing; got {curr!r} after {prev!r}")

    t_len = len(clean_dates)
    a_len = len(clean_symbols)
    date_to_idx = {d: i for i, d in enumerate(clean_dates)}
    effective_cutoff = cutoff_date if cutoff_date is not None else clean_dates[-1]

    is_8k_202 = np.zeros((t_len, a_len), dtype=bool)
    is_10qk = np.zeros((t_len, a_len), dtype=bool)
    episodes_by_sym: dict[str, tuple[str, ...]] = {}

    for ai, sym in enumerate(clean_symbols):
        raw_list = filings_by_symbol.get(sym, ())
        dated_events: list[tuple[str, bool]] = []
        for row in raw_list:
            form = str(row.get("form", "")).strip().upper()
            fdate = str(row.get("filingDate", "")).strip()
            if not fdate or len(fdate) != 10:
                continue
            if fdate > effective_cutoff:
                continue
            items_raw = row.get("items", ())
            if isinstance(items_raw, str):
                items = [x.strip() for x in items_raw.split(",") if x.strip()]
            else:
                items = [str(x).strip() for x in (items_raw or ())]
            flag_8k = form in ("8-K", "8-K/A") and "2.02" in items
            flag_10 = form in ("10-Q", "10-K")
            if not (flag_8k or flag_10):
                continue

            et_date, is_after_close = parse_edgar_acceptance_et(
                row.get("acceptanceDateTime"),
                fdate,
                close_cutoff_hm=close_cutoff_hm,
                session_close_cutoffs_et=session_close_cutoffs_et,
                use_default_early_closes=use_default_early_closes,
            )
            if et_date > effective_cutoff:
                continue
            idx, eff_date = _effective_session_date(et_date, is_after_close, clean_dates, date_to_idx)
            if not eff_date or eff_date > effective_cutoff:
                continue
            if idx is not None:
                if flag_8k:
                    is_8k_202[idx, ai] = True
                if flag_10:
                    is_10qk[idx, ai] = True
            dated_events.append((eff_date, flag_8k))
        episodes_by_sym[sym] = _collapse_quarterly_episodes(dated_events, min_gap_days=episode_min_gap_days)

    return EdgarAlignedPanel(
        dates=clean_dates,
        symbols=clean_symbols,
        is_8k_202=is_8k_202,
        is_10qk=is_10qk,
        is_earnings_filing=is_8k_202 | is_10qk,
        episode_dates_by_symbol=episodes_by_sym,
        cutoff_date=cutoff_date,
    )


def compute_causal_eap_windows(
    dates: Sequence[str],
    symbols: Sequence[str],
    episode_dates_by_symbol: Mapping[str, Sequence[str]],
    *,
    method: EapMethod = "hybrid",
    recent_report_cooldown_days: int = 45,
    prior_year_min_age_days: int = 335,
    prior_year_max_age_days: int = 385,
    cadence_min_days: int = 80,
    cadence_max_days: int = 102,
    default_cadence_days: int = 91,
) -> CausalEapWindows:
    """Compute strictly causal business days until next expected quarterly earnings (Frazzini & Lamont 2007).

    At each session `t` with calendar date `D_t`, uses ONLY episodes with effective date `<= D_t`:
      - If the company reported within the last `recent_report_cooldown_days`, `busdays_to_expected`
        is `NaN` (not in a pre-announcement window).
      - Otherwise estimates `expected_date` strictly from prior-year same-quarter (`+364d` or `+365d`)
        and/or rolling median quarterly cadence, and counts weekday business days via `np.busday_count`
        without peeking at `dates[t+1:]`.
    """
    if method not in ("prior_year_364", "prior_year_365", "rolling_cadence", "hybrid"):
        raise ValueError(f"Unsupported EAP method: {method!r}")

    clean_dates = tuple(str(d) for d in dates)
    clean_symbols = tuple(str(s) for s in symbols)
    t_len = len(clean_dates)
    a_len = len(clean_symbols)

    date_objs = [dt.date.fromisoformat(d) for d in clean_dates]
    date_np64 = [np.datetime64(d, "D") for d in clean_dates]

    busdays_out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    days_since_out = np.full((t_len, a_len), np.nan, dtype=np.float64)

    lag_days = 365 if method == "prior_year_365" else 364

    for ai, sym in enumerate(clean_symbols):
        raw_eps = sorted(set(episode_dates_by_symbol.get(sym, ())))
        if not raw_eps:
            continue
        ep_objs = [dt.date.fromisoformat(d) for d in raw_eps]
        n_eps = len(ep_objs)
        cursor = 0  # number of episodes with ep_objs[k] <= D_t

        for ti, curr_date in enumerate(date_objs):
            while cursor < n_eps and ep_objs[cursor] <= curr_date:
                cursor += 1
            if cursor == 0:
                continue

            last_ep = ep_objs[cursor - 1]
            since = (curr_date - last_ep).days
            days_since_out[ti, ai] = float(since)
            if since < recent_report_cooldown_days:
                continue

            expected_date: dt.date | None = None
            if method in ("prior_year_364", "prior_year_365", "hybrid"):
                # Search past episodes strictly <= curr_date for same-quarter prior-year match
                best_ep: dt.date | None = None
                best_dist = 10**9
                for k in range(cursor - 1, -1, -1):
                    age = (curr_date - ep_objs[k]).days
                    if age > prior_year_max_age_days:
                        break
                    if prior_year_min_age_days <= age <= prior_year_max_age_days:
                        dist = abs(age - lag_days)
                        if dist < best_dist:
                            best_dist = dist
                            best_ep = ep_objs[k]
                if best_ep is not None:
                    expected_date = best_ep + dt.timedelta(days=lag_days)

            if expected_date is None and method in ("rolling_cadence", "hybrid"):
                if cursor >= 3:
                    gaps = [
                        (ep_objs[k] - ep_objs[k - 1]).days
                        for k in range(max(1, cursor - 8), cursor)
                        if cadence_min_days <= (ep_objs[k] - ep_objs[k - 1]).days <= cadence_max_days
                    ]
                    cadence = round(float(np.median(gaps))) if gaps else default_cadence_days
                else:
                    cadence = default_cadence_days
                expected_date = last_ep + dt.timedelta(days=cadence)

            if expected_date is not None:
                # Deterministic Mon-Fri business day count (uses zero future tape dates!)
                exp_np64 = np.datetime64(expected_date.isoformat(), "D")
                bd = int(np.busday_count(date_np64[ti], exp_np64))
                busdays_out[ti, ai] = float(bd)

    return CausalEapWindows(
        busdays_to_expected=busdays_out,
        days_since_last_episode=days_since_out,
        method=method,
    )


def rolling_pca_residuals_fast(
    returns: Any,
    window: int = 126,
    n_components: int = 8,
    *,
    lag_loadings: bool = True,
    min_valid_assets: int = 20,
    device: str = "auto",
) -> tuple[np.ndarray, np.ndarray]:
    """Fast strictly causal rolling PCA `K`-factor residualization (PyTorch CUDA or NumPy CPU).

    At each bar `t`:
      - When `lag_loadings=True` (default), fits the top `K` eigenvectors strictly on
        `[t - window .. t - 1]` and projects `returns[t]` out-of-sample (first valid bar `t = window`).
      - When `lag_loadings=False`, fits on `[t - window + 1 .. t]` (first valid bar `t = window - 1`).

    Uses batched symmetric eigendecomposition (`eigh`) of the `(A, A)` trailing covariance on GPU
    when all assets are valid in a contiguous chunk, with exact masked per-bar fallback whenever
    any asset has missing history. Outputs are always returned as `float64` NumPy arrays matching
    `rolling_pca_residuals` up to floating-point precision.
    """
    if window < 2:
        raise ValueError(f"window must be >= 2, got {window}")
    if n_components < 1:
        raise ValueError(f"n_components must be >= 1, got {n_components}")

    r_np = np.asarray(returns, dtype=np.float64)
    if r_np.ndim != 2:
        raise ValueError(f"returns must have shape (T, A), got {r_np.shape}")
    t_len, a_len = r_np.shape
    start_t = window if lag_loadings else window - 1

    residuals = np.full((t_len, a_len), np.nan, dtype=np.float64)
    loadings = np.full((t_len, a_len, n_components), np.nan, dtype=np.float64)
    if t_len <= start_t:
        return residuals, loadings

    _, torch_dev = resolve_device(device)
    use_torch = torch is not None and torch_dev is not None

    finite = np.isfinite(r_np)
    # Identify bars where all assets are valid over the fit window + current bar
    full_valid_bars: list[int] = []
    partial_bars: list[int] = []
    for t in range(start_t, t_len):
        w_start = t - window if lag_loadings else t - window + 1
        w_end = t if lag_loadings else t + 1
        if bool(np.all(finite[w_start:w_end]) and np.all(finite[t])):
            full_valid_bars.append(t)
        else:
            partial_bars.append(t)

    if full_valid_bars and a_len >= max(min_valid_assets, n_components + 1):
        k = min(n_components, a_len - 1, window)
        if use_torch:  # pragma: no cover - PyTorch CUDA/GPU path
            r_t = torch.as_tensor(r_np, dtype=torch.float64, device=torch_dev)
            # Process in chunks to keep GPU VRAM bounded (< 200 MB even for large T)
            chunk_size = 256
            for c0 in range(0, len(full_valid_bars), chunk_size):
                batch_t = full_valid_bars[c0 : c0 + chunk_size]
                wins = torch.stack(
                    [
                        r_t[(t - window if lag_loadings else t - window + 1) : (t if lag_loadings else t + 1)]
                        for t in batch_t
                    ],
                    dim=0,
                )  # (B, W, A)
                mu = torch.mean(wins, dim=1)  # (B, A)
                centered = wins - mu.unsqueeze(1)  # (B, W, A)
                cov = torch.bmm(centered.transpose(1, 2), centered)  # (B, A, A) symmetric PSD
                _, evecs = torch.linalg.eigh(cov)  # ascending eigenvalues -> last k cols are top-k
                v_k = torch.flip(evecs[:, :, -k:], dims=[2])  # (B, A, k)
                # Canonicalize column signs deterministically
                max_idx = torch.argmax(torch.abs(v_k), dim=1, keepdim=True)  # (B, 1, k)
                max_vals = torch.gather(v_k, dim=1, index=max_idx)
                signs = torch.where(max_vals < 0.0, -1.0, 1.0)
                v_k = v_k * signs
                idx_t = torch.tensor(batch_t, dtype=torch.long, device=torch_dev)
                curr = r_t.index_select(0, idx_t) - mu  # (B, A)
                scores = torch.bmm(curr.unsqueeze(1), v_k)  # (B, 1, k)
                proj = torch.bmm(scores, v_k.transpose(1, 2)).squeeze(1)  # (B, A)
                res_batch = (curr - proj).detach().cpu().numpy()
                v_k_np = v_k.detach().cpu().numpy()
                for bi, t in enumerate(batch_t):
                    residuals[t] = res_batch[bi]
                    loadings[t, :, :k] = v_k_np[bi]
                    if k < n_components:
                        loadings[t, :, k:] = 0.0
        else:
            for t in full_valid_bars:
                w_start = t - window if lag_loadings else t - window + 1
                w_end = t if lag_loadings else t + 1
                win = r_np[w_start:w_end]
                mu = np.mean(win, axis=0)
                centered = win - mu[None, :]
                cov = centered.T @ centered
                _, evecs = np.linalg.eigh(cov)
                v_k = evecs[:, -k:][:, ::-1]
                max_idx = np.argmax(np.abs(v_k), axis=0)
                signs = np.where(v_k[max_idx, np.arange(k)] < 0.0, -1.0, 1.0)
                v_k = v_k * signs[None, :]
                curr = r_np[t] - mu
                residuals[t] = curr - (curr @ v_k) @ v_k.T
                loadings[t, :, :k] = v_k
                if k < n_components:
                    loadings[t, :, k:] = 0.0

    # Exact masked fallback for partial-history bars (e.g., before LIN listing)
    for t in partial_bars:
        w_start = t - window if lag_loadings else t - window + 1
        w_end = t if lag_loadings else t + 1
        valid_assets = np.all(finite[w_start:w_end], axis=0) & finite[t]
        valid_idx = np.flatnonzero(valid_assets)
        n_valid = len(valid_idx)
        if n_valid < max(min_valid_assets, n_components + 1):
            continue
        k = min(n_components, n_valid - 1, window)
        win = r_np[w_start:w_end][:, valid_idx]
        mu = np.mean(win, axis=0)
        centered = win - mu[None, :]
        cov = centered.T @ centered
        _, evecs = np.linalg.eigh(cov)
        v_k = evecs[:, -k:][:, ::-1]
        max_idx = np.argmax(np.abs(v_k), axis=0)
        signs = np.where(v_k[max_idx, np.arange(k)] < 0.0, -1.0, 1.0)
        v_k = v_k * signs[None, :]
        curr = r_np[t, valid_idx] - mu
        residuals[t, valid_idx] = curr - (curr @ v_k) @ v_k.T
        loadings[t, valid_idx, :k] = v_k
        if k < n_components:
            loadings[t, valid_idx, k:] = 0.0

    return residuals, loadings


def compute_pca_shock_features(
    returns: np.ndarray,
    volumes: np.ndarray,
    *,
    opens: np.ndarray | None = None,
    highs: np.ndarray | None = None,
    lows: np.ndarray | None = None,
    closes: np.ndarray | None = None,
    pca_window: int = 126,
    n_components: int = 8,
    lag_loadings: bool = True,
    z_window: int = 63,
    vol_window: int = 20,
    gk_window: int = 20,
    min_valid_assets: int = 20,
    eps: float = 1e-12,
    device: str = "auto",
) -> PcaShockFeatures:
    """Compute strictly causal PCA residual shocks, trailing residual z-scores, rel-vol, and GK vol.

    Critical causality detail:
      - `resid_z[t, a]` divides `residuals[t, a]` by the trailing sample std of
        `residuals[t - z_window .. t - 1, a]` (strictly lagged by 1 bar so the shock at `t`
        does not inflate its own denominator!).
      - `rel_vol[t, a]` divides `volumes[t, a]` by the trailing mean of
        `volumes[t - vol_window .. t - 1, a]` (strictly lagged by 1 bar).
    """
    if z_window < 2 or vol_window < 2:
        raise ValueError("z_window and vol_window must be >= 2")
    r_np = np.asarray(returns, dtype=np.float64)
    v_np = np.asarray(volumes, dtype=np.float64)
    if r_np.ndim != 2 or r_np.shape != v_np.shape:
        raise ValueError(f"returns {r_np.shape} and volumes {v_np.shape} must share 2D shape (T, A)")
    t_len, a_len = r_np.shape

    residuals, loadings = rolling_pca_residuals_fast(
        r_np,
        window=pca_window,
        n_components=n_components,
        lag_loadings=lag_loadings,
        min_valid_assets=min_valid_assets,
        device=device,
    )

    # Strictly lagged trailing std of residuals over [t - z_window .. t - 1]
    resid_z = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len > z_window:
        res_valid = np.isfinite(residuals)
        res_clean = np.where(res_valid, residuals, 0.0)
        win_res = np.lib.stride_tricks.sliding_window_view(res_clean[:-1], window_shape=z_window, axis=0)
        win_val = np.lib.stride_tricks.sliding_window_view(res_valid[:-1], window_shape=z_window, axis=0)
        all_ok = np.all(win_val, axis=-1) & res_valid[z_window:]
        # Use demeaned sample std on trailing window
        mu_tr = np.mean(win_res, axis=-1)
        std_tr = np.std(win_res, axis=-1, ddof=1)
        safe_std = np.where(std_tr > eps, std_tr, 1.0)
        resid_z[z_window:] = np.where(all_ok & (std_tr > eps), (residuals[z_window:] - mu_tr) / safe_std, np.nan)

    # Strictly lagged trailing mean of volume over [t - vol_window .. t - 1]
    rel_vol = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len > vol_window:
        vol_valid = np.isfinite(v_np) & (v_np > 0.0)
        vol_clean = np.where(vol_valid, v_np, 0.0)
        win_v = np.lib.stride_tricks.sliding_window_view(vol_clean[:-1], window_shape=vol_window, axis=0)
        win_vv = np.lib.stride_tricks.sliding_window_view(vol_valid[:-1], window_shape=vol_window, axis=0)
        all_v_ok = np.all(win_vv, axis=-1) & vol_valid[vol_window:]
        mean_v = np.mean(win_v, axis=-1)
        safe_mv = np.where(mean_v > eps, mean_v, 1.0)
        rel_vol[vol_window:] = np.where(all_v_ok & (mean_v > eps), v_np[vol_window:] / safe_mv, np.nan)

    gk_vol: np.ndarray | None = None
    if opens is not None and highs is not None and lows is not None and closes is not None:
        _, torch_dev = resolve_device(device)
        if torch is not None and torch_dev is not None:  # pragma: no cover - GPU path
            gk_t = garman_klass_vol(
                torch.as_tensor(opens, dtype=torch.float64, device=torch_dev),
                torch.as_tensor(highs, dtype=torch.float64, device=torch_dev),
                torch.as_tensor(lows, dtype=torch.float64, device=torch_dev),
                torch.as_tensor(closes, dtype=torch.float64, device=torch_dev),
                window=gk_window,
                floor=0.05,
            )
            gk_vol = gk_t.detach().cpu().numpy()
        else:
            gk_vol = garman_klass_vol(opens, highs, lows, closes, window=gk_window, floor=0.05)

    return PcaShockFeatures(
        residuals=residuals,
        loadings=loadings,
        resid_z=resid_z,
        rel_vol=rel_vol,
        gk_vol=gk_vol,
    )


def _compute_trigger_matrix(
    resid_z: np.ndarray,
    rel_vol: np.ndarray,
    gk_vol: np.ndarray | None,
    edgar_8k202: np.ndarray | None,
    edgar_all: np.ndarray | None,
    config: PeadConfig,
) -> np.ndarray:
    """Build strictly causal per-bar event trigger scores `(T, A)` (0.0 when no event triggers).

    Causality of `edgar_confirm_lag`:
      - If a price+volume shock happened at `t` AND an EDGAR filing effective session occurred in
        `[t - edgar_post_lag .. t]`, the signal fires at `t` using `resid_z[t]`, `rel_vol[t]`.
      - If `edgar_confirm_lag >= 1` and a price+volume shock happened at `t - 1` (without a filing
        yet on `t - 1`) and the EDGAR filing arrives at `t`, the signal fires causally at `t`
        using `resid_z[t - 1]`, `rel_vol[t - 1]` — ZERO future lookahead!
    """
    t_len, _a_len = resid_z.shape
    raw_valid = np.isfinite(resid_z) & np.isfinite(rel_vol)
    shock_mask = raw_valid & (np.abs(resid_z) >= config.z_threshold) & (rel_vol >= config.rel_vol_min)

    def _score_values(z_arr: np.ndarray, rv_arr: np.ndarray, gk_arr: np.ndarray | None) -> np.ndarray:
        z_clipped = np.clip(np.where(np.isfinite(z_arr), z_arr, 0.0), -config.z_cap, config.z_cap)
        if config.scoring == "equal_dollar":
            return np.sign(z_clipped)
        if config.scoring == "z_magnitude":
            return z_clipped
        if config.scoring == "sign_inv_vol":
            inv_v = (
                np.where(
                    (gk_arr is not None) & np.isfinite(gk_arr) & (gk_arr > 0.01), 1.0 / np.maximum(gk_arr, 0.05), 1.0
                )
                if gk_arr is not None
                else np.ones_like(z_clipped)
            )
            return np.sign(z_clipped) * inv_v
        if config.scoring == "z_vol_scaled":
            vol_mult = np.log1p(np.maximum(np.where(np.isfinite(rv_arr), rv_arr, 0.0), 0.0))
            if gk_arr is not None:
                inv_v = np.where(np.isfinite(gk_arr) & (gk_arr > 0.01), 1.0 / np.maximum(gk_arr, 0.05), 0.0)
            else:
                inv_v = np.ones_like(z_clipped)
            return z_clipped * vol_mult * inv_v
        raise ValueError(f"Unsupported scoring mode: {config.scoring!r}")

    base_scores = _score_values(resid_z, rel_vol, gk_vol)

    if config.event_filter == "all":
        return np.where(shock_mask, base_scores, 0.0)

    if config.event_filter == "edgar_8k202":
        if edgar_8k202 is None:
            raise ValueError("edgar_8k202 matrix required for event_filter='edgar_8k202'")
        ev_mat = np.asarray(edgar_8k202, dtype=bool)
    elif config.event_filter in ("edgar_all", "non_earnings"):
        if edgar_all is None:
            raise ValueError(f"edgar_all matrix required for event_filter={config.event_filter!r}")
        ev_mat = np.asarray(edgar_all, dtype=bool)
    else:
        raise ValueError(f"Unsupported event_filter: {config.event_filter!r}")

    # Trailing causal filing window: filing occurred in [t - edgar_post_lag .. t]
    recent_filing = ev_mat.copy()
    for lag in range(1, max(0, config.edgar_post_lag) + 1):
        recent_filing[lag:] |= ev_mat[:-lag]

    if config.event_filter == "non_earnings":
        # Non-earnings ablation: shock NOT within causal trailing filing window
        # (also exclude 1-day post-shock window only using past filings, staying strictly causal)
        return np.where(shock_mask & (~recent_filing), base_scores, 0.0)

    # Event-verified PEAD:
    # (1) Shock at t matched by filing in [t - edgar_post_lag .. t]
    immediate = shock_mask & recent_filing
    out = np.where(immediate, base_scores, 0.0)
    consumed = immediate.copy()

    # (2) Optional strictly causal delayed confirmation: shock at t - lag (not already consumed)
    #     confirmed by filing arriving at t -> enters at close of t and consumes the shock once.
    for lag in range(1, max(0, config.edgar_confirm_lag) + 1):
        if lag >= t_len:
            break
        prior_shock = shock_mask[:-lag] & (~consumed[:-lag])
        confirmed_now = prior_shock & ev_mat[lag:] & (out[lag:] == 0.0)
        out[lag:] = np.where(confirmed_now, base_scores[:-lag], out[lag:])
        consumed[:-lag] |= confirmed_now

    return out


def _apply_holding_decay(triggers: np.ndarray, hold_days: int, decay: DecayMode, exp_half_life: float) -> np.ndarray:
    """Strictly causal convolution of event triggers over `[t - hold_days + 1 .. t]`."""
    if hold_days < 1:
        raise ValueError(f"hold_days must be >= 1, got {hold_days}")
    t_len, a_len = triggers.shape
    if decay == "boxcar":
        kernel = np.ones(hold_days, dtype=np.float64)
    elif decay == "linear":
        kernel = np.array([(hold_days - age) / float(hold_days) for age in range(hold_days)], dtype=np.float64)
    elif decay == "exp":
        if exp_half_life <= 0.0:
            raise ValueError(f"exp_half_life must be > 0, got {exp_half_life}")
        lam = math.log(2.0) / exp_half_life
        kernel = np.array([math.exp(-lam * age) for age in range(hold_days)], dtype=np.float64)
    else:
        raise ValueError(f"Unsupported decay mode: {decay!r}")

    active = np.zeros((t_len, a_len), dtype=np.float64)
    for age in range(hold_days):
        w_age = kernel[age]
        if age == 0:
            active += w_age * triggers
        elif age < t_len:
            active[age:] += w_age * triggers[:-age]
    return active


def build_pead_weights(
    features: PcaShockFeatures,
    config: PeadConfig,
    *,
    edgar_panel: EdgarAlignedPanel | None = None,
    valid_close_mask: np.ndarray | None = None,
    sector_ids: Sequence[Any] | None = None,
) -> np.ndarray:
    """Build strictly causal survivor-neutral stock-vs-stock L/S weights `(T, A)` for PEAD.

    Guarantees:
      - Zero lookahead: modifying any bar or filing at `> t` leaves `weights[:t+1]` bitwise identical.
      - Zero allocation to assets without a valid close mark on day `t`.
      - Exact dollar neutrality (`abs(sum(w[t])) < 1e-10`) on every active session.
    """
    resid_z = features.resid_z
    t_len, a_len = resid_z.shape
    edgar_8k = edgar_panel.is_8k_202 if edgar_panel is not None else None
    edgar_all = edgar_panel.is_earnings_filing if edgar_panel is not None else None

    triggers = _compute_trigger_matrix(
        resid_z=resid_z,
        rel_vol=features.rel_vol,
        gk_vol=features.gk_vol,
        edgar_8k202=edgar_8k,
        edgar_all=edgar_all,
        config=config,
    )
    active = _apply_holding_decay(triggers, config.hold_days, config.decay, config.exp_half_life)

    valid_mask = np.isfinite(features.residuals)
    if valid_close_mask is not None:
        valid_mask = valid_mask & np.asarray(valid_close_mask, dtype=bool)
    active = np.where(valid_mask, active, 0.0)

    weights = np.zeros((t_len, a_len), dtype=np.float64)
    half_gross = 0.5 * config.gross_leverage

    if config.neutralization == "equal_dollar_ls":
        for t in range(t_len):
            row = active[t]
            pos = row > 0.0
            neg = row < 0.0
            n_pos = int(np.sum(pos))
            n_neg = int(np.sum(neg))
            if n_pos == 0 or n_neg == 0:
                continue
            scale = min(1.0, min(n_pos, n_neg) / float(max(1, config.min_side_breadth)))
            target_side = half_gross * scale
            pos_vals = row[pos]
            neg_vals = -row[neg]
            w_pos = pos_vals / float(np.sum(pos_vals)) * target_side
            w_neg = neg_vals / float(np.sum(neg_vals)) * target_side
            if config.max_single_weight > 0.0:
                w_pos = np.minimum(w_pos, config.max_single_weight)
                w_neg = np.minimum(w_neg, config.max_single_weight)
                # Re-balance sides to exact dollar-neutrality without exceeding cap
                side_sum = min(float(np.sum(w_pos)), float(np.sum(w_neg)))
                if side_sum <= 1e-12:
                    continue
                w_pos = w_pos * (side_sum / float(np.sum(w_pos)))
                w_neg = w_neg * (side_sum / float(np.sum(w_neg)))
            weights[t, pos] = w_pos
            weights[t, neg] = -w_neg
        return weights

    if config.neutralization in ("pca_neutral_ls", "sector_pca_neutral_ls"):
        use_sectors = sector_ids if config.neutralization == "sector_pca_neutral_ls" else None
        for t in range(t_len):
            row = active[t]
            nz_mask = np.abs(row) > 0.0
            n_active = int(np.sum(nz_mask))
            if n_active == 0:
                continue
            fl_t = features.loadings[t]
            eligible = valid_mask[t] & np.all(np.isfinite(fl_t), axis=1)
            if int(np.sum(eligible)) <= fl_t.shape[1] + 2:
                continue
            raw_row = np.where(eligible, row, np.nan)
            scale = min(1.0, n_active / float(max(1, config.min_active_breadth)))
            target_gross = config.gross_leverage * scale
            proj = neutralize_weights(
                raw_row,
                factor_loadings=fl_t,
                sector_ids=use_sectors,
                dollar_neutral=True,
                gross_leverage=target_gross,
            )
            if config.max_single_weight > 0.0:
                max_abs = float(np.max(np.abs(proj)))
                if max_abs > config.max_single_weight:
                    proj = proj * (config.max_single_weight / max_abs)
            weights[t] = proj
        return weights

    raise ValueError(f"Unsupported neutralization mode: {config.neutralization!r}")


def build_eap_weights(
    eap_windows: CausalEapWindows,
    *,
    min_lead_busdays: int = 1,
    max_lead_busdays: int = 5,
    valid_close_mask: np.ndarray | None = None,
    sector_ids: Sequence[Any] | None = None,
    factor_loadings: np.ndarray | None = None,
    gk_vol: np.ndarray | None = None,
    gross_leverage: float = 1.0,
    min_announcers: int = 3,
    min_breadth_scale: int = 6,
    max_single_weight: float = 0.15,
) -> np.ndarray:
    """Build strictly causal survivor-neutral L/S Earnings Announcement Premium weights `(T, A)`.

    Long stocks entering the causal pre-earnings window `[min_lead_busdays, max_lead_busdays]`
    before expected quarterly earnings vs. short non-announcers in the same GICS sector and/or
    PCA subspace, strictly dollar-neutral and zero-lookahead.
    """
    bd = eap_windows.busdays_to_expected
    t_len, a_len = bd.shape
    in_window = np.isfinite(bd) & (bd >= float(min_lead_busdays)) & (bd <= float(max_lead_busdays))
    valid_mask = (
        np.ones((t_len, a_len), dtype=bool) if valid_close_mask is None else np.asarray(valid_close_mask, dtype=bool)
    )
    in_window = in_window & valid_mask

    raw_sig = in_window.astype(np.float64)
    if gk_vol is not None:
        gk = np.asarray(gk_vol, dtype=np.float64)
        inv_v = np.where(np.isfinite(gk) & (gk > 0.01), 1.0 / np.maximum(gk, 0.05), 0.0)
        raw_sig = raw_sig * inv_v

    weights = np.zeros((t_len, a_len), dtype=np.float64)
    for t in range(t_len):
        elig = valid_mask[t]
        fl_t = None
        if factor_loadings is not None:
            fl_t = factor_loadings[t]
            elig = elig & np.all(np.isfinite(fl_t), axis=1)
        elig_ann = in_window[t] & elig & (raw_sig[t] > 0.0)
        n_ann = int(np.sum(elig_ann))
        if n_ann < min_announcers:
            continue
        if int(np.sum(elig)) < n_ann + 5:
            continue
        row = np.where(elig, raw_sig[t], np.nan)
        scale = min(1.0, n_ann / float(max(1, min_breadth_scale)))
        proj = neutralize_weights(
            row,
            factor_loadings=fl_t,
            sector_ids=sector_ids,
            dollar_neutral=True,
            gross_leverage=gross_leverage * scale,
        )
        if max_single_weight > 0.0:
            max_abs = float(np.max(np.abs(proj)))
            if max_abs > max_single_weight:
                proj = proj * (max_single_weight / max_abs)
        weights[t] = proj
    return weights


def blend_and_rebalance_weights(
    pead_weights: Any,
    eap_weights: Any | None = None,
    *,
    eap_alpha: float = 0.0,
    gp_risk_aversion: float = 1.0,
    gp_impact_cost: float = 0.0,
    gp_no_trade_band: float = 0.0,
    exit_zero_targets: bool = False,
    re_neutralize_dollar: bool = True,
    valid_close_mask: np.ndarray | None = None,
) -> np.ndarray:
    """Causally blend PEAD + EAP books and apply Garleanu-Pedersen partial-adjustment smoothing.

    When `exit_zero_targets=True`, positions whose blended aim weight is exactly zero bypass
    `gp_impact_cost` and `gp_no_trade_band` and flatten immediately, preventing stale dust
    accumulation across inactive names on sparse event-driven books. Eligibility masking and
    dollar re-neutralization are applied inside the recurrence so each session rebalances
    against the actual holdings carried from the prior session.
    """
    if not (0.0 <= eap_alpha <= 1.0):
        raise ValueError(f"eap_alpha must lie in [0, 1], got {eap_alpha}")
    if not math.isfinite(gp_risk_aversion) or gp_risk_aversion <= 0.0:
        raise ValueError(f"gp_risk_aversion must be positive and finite, got {gp_risk_aversion}")
    if not math.isfinite(gp_impact_cost) or gp_impact_cost < 0.0:
        raise ValueError(f"gp_impact_cost must be non-negative and finite, got {gp_impact_cost}")
    if not math.isfinite(gp_no_trade_band) or gp_no_trade_band < 0.0:
        raise ValueError(f"gp_no_trade_band must be non-negative and finite, got {gp_no_trade_band}")

    w_p = np.asarray(pead_weights, dtype=np.float64)
    if eap_weights is not None and eap_alpha > 0.0:
        w_e = np.asarray(eap_weights, dtype=np.float64)
        if w_e.shape != w_p.shape:
            raise ValueError(f"eap_weights shape {w_e.shape} must match pead_weights {w_p.shape}")
        aim = (1.0 - eap_alpha) * w_p + eap_alpha * w_e
    else:
        aim = w_p.copy()

    valid_mask: np.ndarray | None = None
    if valid_close_mask is not None:
        valid_mask = np.asarray(valid_close_mask, dtype=bool)
        if valid_mask.shape != aim.shape:
            raise ValueError(f"valid_close_mask shape {valid_mask.shape} must match pead_weights {aim.shape}")

    if gp_impact_cost == 0.0:
        rate = 1.0
    else:
        q = 0.5 * (
            -gp_risk_aversion + math.sqrt(gp_risk_aversion * gp_risk_aversion + 4.0 * gp_risk_aversion * gp_impact_cost)
        )
        rate = q / gp_impact_cost

    use_gp = gp_impact_cost > 0.0 or gp_no_trade_band > 0.0
    t_len, a_len = aim.shape
    w_prev = np.zeros(a_len, dtype=np.float64)
    w_out = np.empty((t_len, a_len), dtype=np.float64)
    for t in range(t_len):
        target_t = aim[t]
        if use_gp:
            raw_delta = rate * (target_t - w_prev)
            if gp_no_trade_band > 0.0:
                delta = np.sign(raw_delta) * np.maximum(np.abs(raw_delta) - gp_no_trade_band, 0.0)
            else:
                delta = raw_delta
            w_t = w_prev + delta
            if exit_zero_targets:
                w_t = np.where(np.abs(target_t) <= 1e-12, 0.0, w_t)
        else:
            w_t = target_t.copy()

        if valid_mask is not None:
            w_t = np.where(valid_mask[t], w_t, 0.0)

        if re_neutralize_dollar:
            # Preserve exact dollar neutrality inside the recurrence so the next session
            # rebalances from actual executed holdings rather than drifted intermediates.
            nz = np.abs(w_t) > 1e-12
            if np.any(nz):
                net = float(np.sum(w_t))
                if abs(net) > 1e-10:
                    w_t = w_t.copy()
                    w_t[nz] -= net / float(np.sum(nz))

        w_prev = w_t
        w_out[t] = w_t

    return w_out
