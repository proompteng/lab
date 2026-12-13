from __future__ import annotations

import datetime as dt
import io
import subprocess
import sys
import zipfile

import exchange_calendars as xcals
import numpy as np
import pytest

import bayn_research.intraday.history as history_mod
from bayn_research.intraday.colab_intraday import _pack as pack_colab_bundle
from bayn_research.intraday.history import HistoryWindows, trailing_history_windows

INT64_MIN = int(np.iinfo(np.int64).min)
INT64_MAX = int(np.iinfo(np.int64).max)
EPOCH_ORDINAL = dt.date(1970, 1, 1).toordinal()


def _to_day_key(value: str | int | np.datetime64) -> int:
    if isinstance(value, str):
        return dt.date.fromisoformat(value).toordinal() - EPOCH_ORDINAL
    if isinstance(value, np.datetime64):
        return int(value.astype("datetime64[D]").astype(np.int64))
    return int(value)


def _loop_oracle(
    source_dates,
    decision_dates,
    *,
    window: int,
    lag: int,
    source_eras=None,
    decision_eras=None,
    eligible=None,
    calendar_dates=None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Independent pure-Python loop oracle encoding the mathematical specification directly."""
    src_keys = [_to_day_key(v) for v in source_dates]
    dec_keys = [_to_day_key(v) for v in decision_dates]
    s, m = len(src_keys), len(dec_keys)
    src_elig = [True] * s if eligible is None else [bool(v) for v in eligible]
    s_eras = [0] * s if source_eras is None else [v.item() if isinstance(v, np.generic) else v for v in source_eras]

    runs: dict[object, tuple[int, int]] = {}
    i = 0
    while i < s:
        lbl = s_eras[i]
        j = i + 1
        while j < s and s_eras[j] == lbl:
            j += 1
        assert lbl not in runs
        runs[lbl] = (i, j)
        i = j

    d_eras = None if decision_eras is None else [v.item() if isinstance(v, np.generic) else v for v in decision_eras]

    indices = np.zeros((m, window), dtype=np.int64)
    valid = np.zeros((m, window), dtype=np.bool_)
    dec_idx = np.empty(m, dtype=np.int64)

    if calendar_dates is None:
        global_map: dict[int, tuple[int, object]] = {}
        if d_eras is None:
            for idx, (k, lbl) in enumerate(zip(src_keys, s_eras, strict=True)):
                global_map[k] = (idx, lbl)
        era_maps = {lbl: {src_keys[idx]: idx for idx in range(start, end)} for lbl, (start, end) in runs.items()}
        for q, dk in enumerate(dec_keys):
            if d_eras is None:
                pos, lbl = global_map[dk]
            else:
                lbl = d_eras[q]
                pos = era_maps[lbl][dk]
            dec_idx[q] = pos
            era_start, _ = runs[lbl]
            for slot in range(window):
                cand = pos - lag - window + 1 + slot
                if cand >= era_start and src_elig[cand]:
                    indices[q, slot] = cand
                    valid[q, slot] = True
                else:
                    indices[q, slot] = 0
                    valid[q, slot] = False
        return indices, valid, dec_idx

    cal_keys = [_to_day_key(v) for v in calendar_dates]
    cal_pos = {k: idx for idx, k in enumerate(cal_keys)}
    src_global = {src_keys[idx]: s_eras[idx] for idx in range(s)} if d_eras is None else {}
    era_cal_to_src: dict[object, dict[int, int]] = {}
    for lbl, (start, end) in runs.items():
        era_cal_to_src[lbl] = {cal_pos[src_keys[idx]]: idx for idx in range(start, end)}
    only_era = next(iter(runs)) if len(runs) == 1 else None

    for q, dk in enumerate(dec_keys):
        c_t = cal_pos[dk]
        dec_idx[q] = c_t
        lbl = (
            only_era if (d_eras is None and only_era is not None) else (src_global[dk] if d_eras is None else d_eras[q])
        )
        mapping = era_cal_to_src[lbl]
        for slot in range(window):
            c_cand = c_t - lag - window + 1 + slot
            if c_cand in mapping:
                src_i = mapping[c_cand]
                if src_elig[src_i]:
                    indices[q, slot] = src_i
                    valid[q, slot] = True
                    continue
            indices[q, slot] = 0
            valid[q, slot] = False
    return indices, valid, dec_idx


def _assert_matches_oracle(res: HistoryWindows, *args, **kwargs) -> None:
    exp_idx, exp_val, exp_dec = _loop_oracle(*args, **kwargs)
    assert res.indices.dtype == np.int64 and res.indices.flags.c_contiguous and res.indices.flags.writeable
    assert res.valid.dtype == np.bool_ and res.valid.flags.c_contiguous and res.valid.flags.writeable
    assert res.decision_index.dtype == np.int64 and res.decision_index.flags.c_contiguous
    assert np.array_equal(res.indices, exp_idx)
    assert np.array_equal(res.valid, exp_val)
    assert np.array_equal(res.decision_index, exp_dec)
    assert np.array_equal(res.counts, exp_val.sum(axis=1, dtype=np.int64))
    assert (res.indices >= 0).all()
    assert (res.indices[~res.valid] == 0).all()


def _xnys_dates(start: str, end: str) -> tuple[str, ...]:
    return tuple(xcals.get_calendar("XNYS").sessions_in_range(start, end).strftime("%Y-%m-%d"))


def test_window_120_lag_2_exact_positions_and_no_negative_wraparound():
    dates = _xnys_dates("2019-01-02", "2020-12-31")
    assert len(dates) == 505

    decisions = [dates[0], dates[1], dates[2], dates[60], dates[120], dates[121], dates[-1]]
    res = trailing_history_windows(dates, decisions, window=120, lag=2)
    _assert_matches_oracle(res, dates, decisions, window=120, lag=2)

    assert res.decision_index.tolist() == [0, 1, 2, 60, 120, 121, 504]
    assert res.counts.tolist() == [0, 0, 1, 59, 119, 120, 120]

    # t=2 -> only t-2 == 0 is valid at the rightmost slot (column 119); columns 0..118 stay holes with index 0.
    assert not res.valid[2, :119].any() and res.valid[2, 119]
    assert res.indices[2, 119] == 0
    assert (res.indices[2, :119] == 0).all()

    # t=60 -> t-121..-1 are 61 holes on the left; 0..58 fill columns 61..119 without compacting.
    assert not res.valid[3, :61].any() and res.valid[3, 61:].all()
    assert res.indices[3, 61:].tolist() == list(range(0, 59))

    # t=120 -> exactly 1 hole at column 0 (t-121 == -1 must never wrap to 504), columns 1..119 are 0..118.
    assert not res.valid[4, 0] and res.indices[4, 0] == 0
    assert res.valid[4, 1:].all() and res.indices[4, 1:].tolist() == list(range(0, 119))

    # t=121 and t=504 -> exact t-121..t-2 inclusive; t-1 and t are excluded.
    assert res.valid[5].all() and res.indices[5].tolist() == list(range(0, 120))
    assert res.valid[6].all() and res.indices[6].tolist() == list(range(383, 503))

    # Poisoning the final future row (-1) never contaminates early rows via wraparound.
    values = np.arange(len(dates), dtype=np.float64)
    values[-1] = np.nan
    gathered = np.where(res.valid, values[res.indices], 0.0)
    assert np.isfinite(gathered).all()
    assert gathered[4, 0] == 0.0


def test_early_late_445_753_warmups_60_505_and_unrequested_era_isolation():
    all_dates = _xnys_dates("2019-01-02", "2023-12-29")
    assert len(all_dates) == 1258  # 2019-2020: 505 (60 warmup + 445 scored); 2021-2023: 753 scored

    early_feed = all_dates[:505]  # 60 warmup + 445 scored
    late_feed = all_dates  # 505 warmup + 753 scored
    early_scored = early_feed[60:]
    late_scored = late_feed[505:]
    assert len(early_scored) == 445 and len(late_scored) == 753

    # A hardcoded row offset of 60 aligns feed 1 but silently misaligns all 753 rows of feed 2 by 445 sessions.
    assert early_feed[60] == early_scored[0]
    assert late_feed[60] != late_scored[0]
    assert late_feed[505] == late_scored[0]

    # Layout 1: two contiguous stacked feeds with overlapping warmup calendar dates (explicit decision_eras).
    stacked_dates = early_feed + late_feed
    stacked_eras = np.r_[np.zeros(len(early_feed), dtype=np.int64), np.ones(len(late_feed), dtype=np.int64)]
    combined_decisions = early_scored + late_scored
    combined_eras = np.r_[np.zeros(445, dtype=np.int64), np.ones(753, dtype=np.int64)]

    # Omitting decision_eras on overlapping stacked eras must fail closed as ambiguous.
    with pytest.raises(ValueError, match="overlapping"):
        trailing_history_windows(stacked_dates, combined_decisions, window=120, lag=2, source_eras=stacked_eras)

    w_stacked = trailing_history_windows(
        stacked_dates,
        combined_decisions,
        window=120,
        lag=2,
        source_eras=stacked_eras,
        decision_eras=combined_eras,
    )
    _assert_matches_oracle(
        w_stacked,
        stacked_dates,
        combined_decisions,
        window=120,
        lag=2,
        source_eras=stacked_eras,
        decision_eras=combined_eras,
    )
    # Every valid Era 0 index lies strictly inside [0, 505); every valid Era 1 index lies strictly inside [505, 1763).
    e0_valid_idx = w_stacked.indices[:445][w_stacked.valid[:445]]
    e1_valid_idx = w_stacked.indices[445:][w_stacked.valid[445:]]
    assert int(e0_valid_idx.min()) == 0 and int(e0_valid_idx.max()) == 502
    assert int(e1_valid_idx.min()) == 505 + 384 and int(e1_valid_idx.max()) == 505 + 1255
    # Era 1 has 505 warmup sessions so all 753 scored decisions have full 120-session history from Era 1 alone.
    assert (w_stacked.counts[445:] == 120).all()
    assert w_stacked.counts[0] == 59 and w_stacked.counts[61] == 120

    # Requesting ONLY Era 0 never leaks Era 1's 505 warmup rows (despite identical 2019-2020 dates).
    w_only_e0 = trailing_history_windows(
        stacked_dates,
        early_scored,
        window=120,
        lag=2,
        source_eras=stacked_eras,
        decision_eras=np.zeros(445, dtype=np.int64),
    )
    assert np.array_equal(w_only_e0.indices, w_stacked.indices[:445])
    assert np.array_equal(w_only_e0.valid, w_stacked.valid[:445])
    assert (w_only_e0.indices[w_only_e0.valid] < 505).all()

    # Layout 2: single 1258-session timeline where Era 1 resets at feed change index 505.
    reset_eras = np.r_[np.zeros(505, dtype=np.int64), np.ones(753, dtype=np.int64)]
    w_reset = trailing_history_windows(all_dates, combined_decisions, window=120, lag=2, source_eras=reset_eras)
    _assert_matches_oracle(w_reset, all_dates, combined_decisions, window=120, lag=2, source_eras=reset_eras)
    # Era 1 resets cold at row 505: t=505 and t=506 have 0 valid history; t=507 sees only 505; zero Era 0 bleed.
    assert w_reset.counts[445] == 0 and w_reset.counts[446] == 0 and w_reset.counts[447] == 1
    assert w_reset.indices[447, 119] == 505 and w_reset.valid[447, 119]
    assert (w_reset.indices[445:][w_reset.valid[445:]] >= 505).all()

    # Requesting ONLY Era 1 on the reset timeline leaks zero warmup/scored members from unrequested Era 0.
    w_only_e1 = trailing_history_windows(all_dates, late_scored, window=120, lag=2, source_eras=reset_eras)
    assert np.array_equal(w_only_e1.indices, w_reset.indices[445:])
    assert np.array_equal(w_only_e1.valid, w_reset.valid[445:])
    assert (w_only_e1.indices[w_only_e1.valid] >= 505).all()


def test_irregular_calendar_missing_observations_and_no_compaction_or_rounding():
    # Real XNYS span including weekends, Thanksgiving (2018-11-22), and unplanned G.H.W. Bush closure (2018-12-05).
    cal = _xnys_dates("2018-11-15", "2019-01-15")
    assert "2018-11-22" not in cal and "2018-12-05" not in cal and "2018-12-25" not in cal

    # Off-calendar weekend/holiday/unplanned-closure decisions must be rejected, never rounded to adjacent sessions.
    for bad_date in ("2018-11-22", "2018-12-05", "2018-12-08", "2018-12-25", "2018-11-14", "2019-01-16"):
        with pytest.raises(ValueError, match="decision_dates"):
            trailing_history_windows(cal, [bad_date], window=5, lag=2)
        with pytest.raises(ValueError, match="decision_dates"):
            trailing_history_windows(cal, [bad_date], window=5, lag=2, calendar_dates=cal)

    # Missing observations via `eligible=False` stay holes at their exact scheduled slots.
    elig = np.ones(len(cal), dtype=np.bool_)
    dropped_pos = [3, 7, 8, 12]
    elig[dropped_pos] = False
    res_elig = trailing_history_windows(cal, [cal[15]], window=10, lag=2, eligible=elig)
    _assert_matches_oracle(res_elig, cal, [cal[15]], window=10, lag=2, eligible=elig)
    # Scheduled window for t=15, window=10, lag=2 is [4..13]; positions 7, 8, 12 are holes (slots 3, 4, 8).
    assert res_elig.valid[0].tolist() == [True, True, True, False, False, True, True, True, False, True]
    assert res_elig.indices[0].tolist() == [4, 5, 6, 0, 0, 9, 10, 11, 0, 13]

    # Missing observations physically omitted from `source_dates` with `calendar_dates=cal` give identical holes!
    kept = np.flatnonzero(elig)
    sparse_src = [cal[i] for i in kept.tolist()]
    res_sparse = trailing_history_windows(sparse_src, [cal[15]], window=10, lag=2, calendar_dates=cal)
    _assert_matches_oracle(res_sparse, sparse_src, [cal[15]], window=10, lag=2, calendar_dates=cal)
    assert np.array_equal(res_sparse.valid, res_elig.valid)
    # Valid positions map to the exact same calendar dates without compacting across dropped sessions.
    valid_slots = np.flatnonzero(res_sparse.valid[0])
    assert [sparse_src[i] for i in res_sparse.indices[0, valid_slots]] == [
        cal[i] for i in res_elig.indices[0, valid_slots]
    ]

    # Decision on an unobserved scheduled session (`cal[12]`, dropped from sparse_src) still maps cleanly via calendar.
    res_unobs_dec = trailing_history_windows(sparse_src, [cal[12]], window=6, lag=2, calendar_dates=cal)
    _assert_matches_oracle(res_unobs_dec, sparse_src, [cal[12]], window=6, lag=2, calendar_dates=cal)
    assert res_unobs_dec.decision_index.tolist() == [12]
    # Scheduled slots for t=12, window=6, lag=2 are cal[5..10]; cal[7] and cal[8] are missing -> holes at slots 2, 3.
    assert res_unobs_dec.valid[0].tolist() == [True, True, False, False, True, True]

    # Moving holes from front -> middle -> back within the same window keeps every other slot fixed.
    for hole_slots in ([0, 1], [4, 5], [8, 9]):
        e_shift = np.ones(len(cal), dtype=np.bool_)
        for slot in hole_slots:
            e_shift[4 + slot] = False
        r_shift = trailing_history_windows(cal, [cal[15]], window=10, lag=2, eligible=e_shift)
        for slot in range(10):
            if slot in hole_slots:
                assert not r_shift.valid[0, slot] and r_shift.indices[0, slot] == 0
            else:
                assert r_shift.valid[0, slot] and r_shift.indices[0, slot] == 4 + slot


def test_adversarial_future_mutations_and_unrequested_era_mutations():
    rng = np.random.default_rng(20261213)
    dates = _xnys_dates("2019-01-02", "2023-12-29")
    s = len(dates)
    eras = np.r_[np.zeros(505, dtype=np.int64), np.ones(753, dtype=np.int64)]
    elig = rng.random(s) > 0.08
    labels = rng.normal(0.0, 1.0, size=(s, 4))
    # Inject NaNs at row 0 (sentinel slot) and random missing labels to verify safe masking.
    labels[0, :] = np.nan
    labels[rng.random(labels.shape) < 0.05] = np.nan

    decisions = list(dates[60:505]) + list(dates[505:])
    base_w = trailing_history_windows(dates, decisions, window=120, lag=2, source_eras=eras, eligible=elig)

    def _era_pooled_means(w: HistoryWindows, lbl: np.ndarray) -> np.ndarray:
        gathered = lbl[w.indices]  # (M, W, 4)
        mask = w.valid[..., None] & np.isfinite(gathered)
        cnt = mask.sum(axis=1)
        return np.divide(
            np.where(mask, gathered, 0.0).sum(axis=1),
            cnt,
            out=np.full((len(w.decision_index), lbl.shape[1]), np.nan, dtype=np.float64),
            where=cnt > 0,
        )

    base_means = _era_pooled_means(base_w, labels)

    # Probe decisions across early warmup, era 0 mid/end, era 1 cold start, and era 1 full window.
    for q in (0, 1, 61, 444, 445, 446, 447, 500, 566, 1197):
        t = int(base_w.decision_index[q])
        cut = t - 1  # lag=2 => t-1, t, and all >t are strictly in the causal future for this decision.
        mut_labels = labels.copy()
        mut_labels[cut:] = rng.uniform(-1e6, 1e6, size=mut_labels[cut:].shape)
        mut_labels[t] = np.inf
        mut_labels[-1] = -np.inf
        # Also mutate the entire other era (including its warmup rows!).
        other_era = eras != eras[t]
        mut_labels[other_era] = np.nan
        mut_elig = elig.copy()
        mut_elig[cut:] = ~mut_elig[cut:]
        mut_elig[other_era] = ~mut_elig[other_era]

        mut_w = trailing_history_windows(dates, decisions, window=120, lag=2, source_eras=eras, eligible=mut_elig)
        assert np.array_equal(mut_w.indices[q], base_w.indices[q])
        assert np.array_equal(mut_w.valid[q], base_w.valid[q])
        mut_means = _era_pooled_means(mut_w, mut_labels)
        np.testing.assert_array_equal(mut_means[q], base_means[q])

    # Appending extra future dates to the end of Era 1 never changes any existing decision's window.
    future_dates = _xnys_dates("2024-01-02", "2024-03-28")
    ext_dates = dates + future_dates
    ext_eras = np.r_[eras, np.ones(len(future_dates), dtype=np.int64)]
    ext_elig = np.r_[elig, np.ones(len(future_dates), dtype=np.bool_)]
    ext_w = trailing_history_windows(ext_dates, decisions, window=120, lag=2, source_eras=ext_eras, eligible=ext_elig)
    assert np.array_equal(ext_w.indices, base_w.indices)
    assert np.array_equal(ext_w.valid, base_w.valid)
    assert np.array_equal(ext_w.decision_index, base_w.decision_index)


def test_within_window_reordering_and_query_permutation_invariance():
    rng = np.random.default_rng(77)
    dates = _xnys_dates("2020-01-02", "2020-12-31")
    s = len(dates)
    elig = np.ones(s, dtype=np.bool_)
    elig[[50, 75, 110]] = False
    labels = rng.normal(0.0, 1.0, size=s)

    # Probe decision t=150 (window [29..148] with holes at 50, 75, 110).
    w = trailing_history_windows(dates, [dates[150]], window=120, lag=2, eligible=elig)
    valid_idx = w.indices[0, w.valid[0]]
    assert np.all(np.diff(valid_idx) > 0)

    # Permuting values strictly among the valid positions inside [29..148]:
    # - order-sensitive decay sum changes in exact lockstep with slot positions
    # - order-invariant pooled mean stays unchanged (within fp64 tolerance)
    decay = np.exp(-np.arange(120, dtype=np.float64)[::-1] / 30.0)
    orig_vals = np.where(w.valid[0], labels[w.indices[0]], 0.0)
    orig_weighted = float(orig_vals @ decay)
    orig_mean = float(orig_vals.sum() / w.counts[0])

    rev_labels = labels.copy()
    rev_labels[valid_idx] = labels[valid_idx[::-1]]
    rev_vals = np.where(w.valid[0], rev_labels[w.indices[0]], 0.0)
    rev_weighted = float(rev_vals @ decay)
    rev_mean = float(rev_vals.sum() / w.counts[0])

    assert abs(rev_weighted - orig_weighted) > 1e-3
    assert np.isclose(rev_mean, orig_mean, rtol=0.0, atol=1e-13)
    # Exact slot-by-slot check: slot k reflects rev_labels[29 + k] for every valid slot.
    for slot in range(120):
        if w.valid[0, slot]:
            assert rev_vals[slot] == rev_labels[29 + slot]
        else:
            assert rev_vals[slot] == 0.0 and w.indices[0, slot] == 0

    # Query order permutation & duplicates across multiple eras (simulating shuffled multi-symbol masked rows).
    eras = np.r_[np.zeros(120, dtype=np.int64), np.ones(s - 120, dtype=np.int64)]
    q_dates = np.array([dates[i] for i in rng.integers(0, s, size=250)], dtype="U10")
    w_q = trailing_history_windows(dates, q_dates, window=40, lag=2, source_eras=eras, eligible=elig)
    perm = rng.permutation(len(q_dates))
    w_perm = trailing_history_windows(dates, q_dates[perm], window=40, lag=2, source_eras=eras, eligible=elig)
    assert np.array_equal(w_perm.indices, w_q.indices[perm])
    assert np.array_equal(w_perm.valid, w_q.valid[perm])
    assert np.array_equal(w_perm.decision_index, w_q.decision_index[perm])


def test_offline_era_pooled_label_example_matches_reference():
    rng = np.random.default_rng(1213)
    all_dates = _xnys_dates("2019-01-02", "2023-12-29")
    source_dates = all_dates[:505] + all_dates  # 505 (60 warmup + 445) + 1258 (505 warmup + 753)
    source_eras = np.r_[np.zeros(505, dtype=np.int64), np.ones(1258, dtype=np.int64)]
    source_eligible = rng.random(len(source_dates)) > 0.05
    labels = rng.normal(0.0, 0.02, size=len(source_dates))
    labels[0] = np.nan
    labels[rng.random(len(labels)) < 0.05] = np.nan

    # Simulate realistic multi-row masked decisions (multiple rows per scored session across both eras).
    early_rows = np.repeat(np.arange(60, 505), 3)
    late_rows = np.repeat(np.arange(505, 1258), 3)
    decision_dates = [all_dates[i] for i in early_rows] + [all_dates[i] for i in late_rows]
    decision_eras = np.r_[np.zeros(len(early_rows), dtype=np.int64), np.ones(len(late_rows), dtype=np.int64)]

    windows = trailing_history_windows(
        source_dates,
        decision_dates,
        window=120,
        lag=2,
        source_eras=source_eras,
        decision_eras=decision_eras,
        eligible=source_eligible,
    )
    pooled = labels[windows.indices]
    mask = windows.valid & np.isfinite(pooled)
    count = mask.sum(axis=1)
    era_pooled_mean = np.divide(
        np.where(mask, pooled, 0.0).sum(axis=1),
        count,
        out=np.full(len(decision_dates), np.nan, dtype=np.float64),
        where=count > 0,
    )

    # Independent loop reference pooling strictly within each era's own slice.
    ref = np.full(len(decision_dates), np.nan, dtype=np.float64)
    for idx, (d, era) in enumerate(zip(decision_dates, decision_eras.tolist(), strict=True)):
        offset = 0 if era == 0 else 505
        era_dates = all_dates[:505] if era == 0 else all_dates
        pos = era_dates.index(d)
        vals = [
            labels[offset + p]
            for p in range(pos - 121, pos - 1)
            if p >= 0 and source_eligible[offset + p] and np.isfinite(labels[offset + p])
        ]
        if vals:
            ref[idx] = float(np.mean(vals))

    np.testing.assert_allclose(era_pooled_mean, ref, rtol=0.0, atol=1e-15, equal_nan=True)


def test_calendar_dates_parity_and_large_span_searchsorted_fallback(monkeypatch):
    dates = _xnys_dates("2020-01-02", "2020-12-31")
    eras = np.r_[np.zeros(100, dtype=np.int64), np.ones(len(dates) - 100, dtype=np.int64)]
    rng = np.random.default_rng(99)
    elig = rng.random(len(dates)) > 0.1
    decisions = [dates[i] for i in rng.integers(0, len(dates), size=80)]

    w_direct = trailing_history_windows(dates, decisions, window=30, lag=2, source_eras=eras, eligible=elig)
    w_cal_table = trailing_history_windows(
        dates, decisions, window=30, lag=2, source_eras=eras, eligible=elig, calendar_dates=dates
    )
    assert np.array_equal(w_cal_table.indices, w_direct.indices)
    assert np.array_equal(w_cal_table.valid, w_direct.valid)
    assert np.array_equal(w_cal_table.decision_index, w_direct.decision_index)

    # Exercise the > _DIRECT_TABLE_MAX_SPAN searchsorted fallback path (including all-ineligible era).
    monkeypatch.setattr(history_mod, "_DIRECT_TABLE_MAX_SPAN", 4)
    w_cal_fallback = trailing_history_windows(
        dates, decisions, window=30, lag=2, source_eras=eras, eligible=elig, calendar_dates=dates
    )
    assert np.array_equal(w_cal_fallback.indices, w_direct.indices)
    assert np.array_equal(w_cal_fallback.valid, w_direct.valid)
    assert np.array_equal(w_cal_fallback.decision_index, w_direct.decision_index)

    all_false = np.zeros(len(dates), dtype=np.bool_)
    w_none = trailing_history_windows(
        dates, decisions, window=30, lag=2, source_eras=eras, eligible=all_false, calendar_dates=dates
    )
    assert not w_none.valid.any() and (w_none.indices == 0).all()


def test_date_representations_endianness_readonly_empty_and_extreme_bounds():
    iso = ["1969-12-29", "1969-12-30", "1969-12-31", "1970-01-02", "1970-01-05", "1970-01-06"]
    dec = ["1970-01-06", "1969-12-30", "1970-01-02"]
    ref = trailing_history_windows(iso, dec, window=3, lag=1)
    _assert_matches_oracle(ref, iso, dec, window=3, lag=1)

    dt_le = np.array(iso, dtype="<M8[D]")
    dt_be = dt_le.astype(">M8[D]")
    u_be = np.array(iso).astype(">U10")
    obj_str = np.array(iso, dtype=object)
    int_le = dt_le.view(np.int64).copy()  # includes negative pre-1970 epoch days
    int_be = int_le.astype(">i8")
    int32 = int_le.astype(np.int32)
    str_dt = np.array(iso, dtype=np.dtypes.StringDType()) if hasattr(np.dtypes, "StringDType") else np.array(iso)

    for arr in (dt_le, dt_be, u_be, obj_str, int_le, int_be, int32, str_dt):
        arr.setflags(write=False)

    # ISO strings and datetime64[D] share the same "date" representation and are interoperable.
    for s_ax, d_ax in (
        (dt_le, dec),
        (dt_be, np.array(dec, dtype=">M8[D]")),
        (u_be, np.array(dec, dtype=">U10")),
        (obj_str, np.array(dec, dtype=object)),
        (str_dt, np.array(dec, dtype=str_dt.dtype)),
        (int_le, np.array(dec, dtype="<M8[D]").view(np.int64)),
        (int_be, np.array(dec, dtype="<M8[D]").view(np.int64).astype(">i8")),
        (int32, np.array(dec, dtype="<M8[D]").view(np.int64).tolist()),
        (range(10, 20), range(12, 18, 2)),
    ):
        res = trailing_history_windows(s_ax, d_ax, window=3, lag=1)
        if not isinstance(s_ax, range):
            assert np.array_equal(res.indices, ref.indices)
            assert np.array_equal(res.valid, ref.valid)
            assert np.array_equal(res.decision_index, ref.decision_index)
        else:
            _assert_matches_oracle(res, s_ax, d_ax, window=3, lag=1)

    # String eras in various representations (including big-endian unicode and StringDType).
    for era_arr, dec_era in (
        (np.array(["early"] * 3 + ["late"] * 3, dtype=">U5"), np.array(["late", "early", "late"], dtype="<U5")),
        (
            np.array(["early"] * 3 + ["late"] * 3, dtype=np.dtypes.StringDType()),
            np.array(["late", "early", "late"], dtype=np.dtypes.StringDType()),
        ),
        (np.array(["early"] * 3 + ["late"] * 3, dtype=object), ["late", "early", "late"]),
    ):
        res_e = trailing_history_windows(iso, dec, window=3, lag=1, source_eras=era_arr, decision_eras=dec_era)
        _assert_matches_oracle(res_e, iso, dec, window=3, lag=1, source_eras=era_arr, decision_eras=dec_era)

    # Empty queries and empty sources.
    e0 = trailing_history_windows([], [], window=4, lag=2)
    assert e0.indices.shape == (0, 4) and e0.valid.shape == (0, 4) and e0.decision_index.shape == (0,)
    e1 = trailing_history_windows(iso, [], window=4, lag=2)
    assert e1.indices.shape == (0, 4) and e1.valid.shape == (0, 4) and e1.decision_index.shape == (0,)
    e2 = trailing_history_windows([], [], window=4, lag=2, calendar_dates=iso)
    assert e2.indices.shape == (0, 4)

    # Huge lag near int64 max never overflows or underflows in either path.
    huge_lag = INT64_MAX - 5
    w_huge = trailing_history_windows(iso, dec, window=5, lag=huge_lag)
    assert not w_huge.valid.any() and (w_huge.indices == 0).all()
    w_huge_cal = trailing_history_windows(iso, dec, window=5, lag=huge_lag, calendar_dates=iso)
    assert not w_huge_cal.valid.any() and (w_huge_cal.indices == 0).all()


@pytest.mark.parametrize(
    ("kwargs", "pattern"),
    [
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": 0, "lag": 1}, "window"),
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": -2, "lag": 1}, "window"),
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": True, "lag": 1}, "window"),
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": 2.0, "lag": 1}, "window"),
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": 2, "lag": 0}, "lag"),
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": 2, "lag": -1}, "lag"),
        ({"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": 2, "lag": False}, "lag"),
        (
            {"source_dates": ["2024-01-02"], "decision_dates": ["2024-01-02"], "window": 3, "lag": INT64_MAX - 1},
            "range",
        ),
        ({"source_dates": "2024-01-02", "decision_dates": ["2024-01-02"], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": b"2024-01-02", "decision_dates": ["2024-01-02"], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": np.ma.array([1, 2]), "decision_dates": [1], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": np.array([[1, 2]]), "decision_dates": [1], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": np.array([1.0, 2.0]), "decision_dates": [1.0], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": np.array([True, False]), "decision_dates": [True], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": [True, False], "decision_dates": [True], "window": 1, "lag": 1}, "canonical"),
        (
            {"source_dates": np.array([1, 2], dtype="timedelta64[D]"), "decision_dates": [1], "window": 1, "lag": 1},
            "1D",
        ),
        (
            {
                "source_dates": np.array(["2024-01-02"], dtype="datetime64[ns]"),
                "decision_dates": ["2024-01-02"],
                "window": 1,
                "lag": 1,
            },
            "unit 'D'",
        ),
        (
            {"source_dates": np.array([1, 2], dtype="datetime64[2D]"), "decision_dates": [1], "window": 1, "lag": 1},
            "unit 'D'",
        ),
        (
            {
                "source_dates": np.array(["2024-01-02", "NaT"], dtype="datetime64[D]"),
                "decision_dates": ["2024-01-02"],
                "window": 1,
                "lag": 1,
            },
            "NaT",
        ),
        ({"source_dates": [INT64_MIN, 1], "decision_dates": [1], "window": 1, "lag": 1}, "sentinel"),
        (
            {"source_dates": np.array([1, 2**63], dtype=np.uint64), "decision_dates": [1], "window": 1, "lag": 1},
            "int64",
        ),
        ({"source_dates": np.empty(0, dtype=np.float64), "decision_dates": [], "window": 1, "lag": 1}, "1D"),
        ({"source_dates": np.empty(0, dtype=object), "decision_dates": [], "window": 1, "lag": 1}, "non-empty"),
        ({"source_dates": ["2024-1-2"], "decision_dates": ["2024-1-2"], "window": 1, "lag": 1}, "YYYY-MM-DD"),
        ({"source_dates": ["2024-01"], "decision_dates": ["2024-01"], "window": 1, "lag": 1}, "YYYY-MM-DD"),
        (
            {"source_dates": ["2024-01-02T00:00:00"], "decision_dates": ["2024-01-02"], "window": 1, "lag": 1},
            "YYYY-MM-DD",
        ),
        ({"source_dates": [" 2024-01-02"], "decision_dates": ["2024-01-02"], "window": 1, "lag": 1}, "YYYY-MM-DD"),
        (
            {"source_dates": ["2024-02-30"], "decision_dates": ["2024-02-30"], "window": 1, "lag": 1},
            "day is out of range|YYYY-MM-DD",
        ),
        (
            {"source_dates": np.array(["2024-01"]), "decision_dates": ["2024-01-01"], "window": 1, "lag": 1},
            "YYYY-MM-DD",
        ),
        (
            {"source_dates": np.array(["2024-01-02T09:30"]), "decision_dates": ["2024-01-02"], "window": 1, "lag": 1},
            "YYYY-MM-DD",
        ),
        ({"source_dates": np.array(["NaT"]), "decision_dates": ["2024-01-02"], "window": 1, "lag": 1}, "YYYY-MM-DD"),
        (
            {"source_dates": np.array(["10000-01-01"]), "decision_dates": ["2024-01-02"], "window": 1, "lag": 1},
            "YYYY-MM-DD",
        ),
        (
            {"source_dates": ["2024-01-02", 19725], "decision_dates": ["2024-01-02"], "window": 1, "lag": 1},
            "YYYY-MM-DD",
        ),
        ({"source_dates": [19724, "2024-01-03"], "decision_dates": [19724], "window": 1, "lag": 1}, "int64"),
        ({"source_dates": ["2024-01-02"], "decision_dates": [19724], "window": 1, "lag": 1}, "representation"),
        (
            {
                "source_dates": np.empty(0, dtype=np.int64),
                "decision_dates": np.empty(0, dtype="U10"),
                "window": 1,
                "lag": 1,
            },
            "representation",
        ),
        (
            {"source_dates": ["2024-01-03", "2024-01-02"], "decision_dates": ["2024-01-02"], "window": 1, "lag": 1},
            "strictly increasing",
        ),
        (
            {"source_dates": ["2024-01-02", "2024-01-02"], "decision_dates": ["2024-01-02"], "window": 1, "lag": 1},
            "strictly increasing",
        ),
        ({"source_dates": [], "decision_dates": ["2024-01-02"], "window": 1, "lag": 1}, "empty"),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "decision_eras": [0]},
            "requires source_eras",
        ),
        (
            {"source_dates": [1, 2, 3], "decision_dates": [2], "window": 1, "lag": 1, "source_eras": [0, 1, 0]},
            "contiguous",
        ),
        (
            {"source_dates": [1, 3, 2], "decision_dates": [2], "window": 1, "lag": 1, "source_eras": [0, 0, 0]},
            "strictly increasing",
        ),
        (
            {"source_dates": [1, 2, 2, 3], "decision_dates": [2], "window": 1, "lag": 1, "source_eras": [0, 0, 1, 1]},
            "overlapping",
        ),
        (
            {
                "source_dates": [1, 2],
                "decision_dates": [2],
                "window": 1,
                "lag": 1,
                "source_eras": [0, 0],
                "decision_eras": [1],
            },
            "unknown era",
        ),
        (
            {"source_dates": [], "decision_dates": [1], "window": 1, "lag": 1, "source_eras": [], "decision_eras": [0]},
            "unknown era",
        ),
        (
            {
                "source_dates": [1, 2],
                "decision_dates": [2],
                "window": 1,
                "lag": 1,
                "source_eras": [0, 0],
                "decision_eras": ["a"],
            },
            "era representation",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "source_eras": ["a", "  "]},
            "non-empty",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "source_eras": ["a\x00", "b"]},
            "NUL",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "eligible": [1, 1]},
            "booleans",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "eligible": np.array([1, 1])},
            "boolean",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "eligible": [True]},
            "length",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "calendar_dates": []},
            "non-empty",
        ),
        (
            {"source_dates": [1, 2], "decision_dates": [2], "window": 1, "lag": 1, "calendar_dates": [2, 1]},
            "strictly increasing",
        ),
        (
            {"source_dates": [1, 4], "decision_dates": [1], "window": 1, "lag": 1, "calendar_dates": [1, 2, 3]},
            "source_dates must match exact calendar_dates",
        ),
        (
            {
                "source_dates": [1, 2, 4, 5],
                "decision_dates": [3],
                "window": 1,
                "lag": 1,
                "source_eras": [0, 0, 1, 1],
                "calendar_dates": [1, 2, 3, 4, 5],
            },
            "decision_eras is required",
        ),
    ],
)
def test_rejects_ambiguous_and_malformed_axes(kwargs, pattern):
    with pytest.raises(ValueError, match=pattern):
        trailing_history_windows(**kwargs)


def test_rejects_stringdtype_na_in_dates_and_eras():
    if not hasattr(np.dtypes, "StringDType"):
        pytest.skip("NumPy StringDType unavailable")
    for na in (None, np.nan):
        bad_dates = np.array(["2024-01-02", na], dtype=np.dtypes.StringDType(na_object=na))
        with pytest.raises(ValueError, match="YYYY-MM-DD"):
            trailing_history_windows(bad_dates, ["2024-01-02"], window=1, lag=1)
        bad_eras = np.array(["a", na, "b"], dtype=np.dtypes.StringDType(na_object=na))
        with pytest.raises(ValueError, match="non-empty"):
            trailing_history_windows([1, 2, 3], [1], window=1, lag=1, source_eras=bad_eras)


def test_randomized_loop_oracle_parity_across_eras_calendars_and_contracts():
    rng = np.random.default_rng(2026121304)
    base_cal = _xnys_dates("2018-01-02", "2023-12-29")

    for trial in range(160):
        c_len = int(rng.integers(15, 220))
        c_start = int(rng.integers(0, len(base_cal) - c_len))
        cal_iso = base_cal[c_start : c_start + c_len]
        cal_days = np.array(cal_iso, dtype="datetime64[D]").view(np.int64)

        num_eras = int(rng.choice([1, 2, 3, 5, 11]))
        use_cal = bool(rng.integers(0, 2))
        overlap_eras = num_eras > 1 and bool(rng.integers(0, 2))
        use_str_eras = bool(rng.integers(0, 2))
        use_elig = bool(rng.integers(0, 2))
        repr_mode = trial % 4  # 0: tuple[str], 1: ndarray<U, 2: datetime64[D], 3: int64 day keys

        era_labels = (
            [f"era_{e}" for e in range(num_eras)]
            if use_str_eras
            else (
                list(range(num_eras))
                if trial % 3 == 0
                else [int(v) for v in rng.choice(np.arange(-50, 50), size=num_eras, replace=False)]
            )
        )

        src_positions: list[int] = []
        src_eras_list: list[object] = []
        era_cal_slices: dict[object, list[int]] = {}
        if overlap_eras:
            for lbl in era_labels:
                lo = int(rng.integers(0, max(1, c_len - 5)))
                hi = int(rng.integers(lo + 1, c_len + 1))
                pts = list(range(lo, hi))
                if use_cal and len(pts) > 2:
                    keep = rng.random(len(pts)) > 0.2
                    if not keep.any():
                        keep[0] = True
                    pts = [p for p, k in zip(pts, keep, strict=True) if k]
                era_cal_slices[lbl] = pts
                src_positions.extend(pts)
                src_eras_list.extend([lbl] * len(pts))
        else:
            # Partition disjoint contiguous slices across the calendar (even shuffled era order!).
            cuts = sorted(rng.choice(range(1, c_len), size=min(num_eras - 1, c_len - 1), replace=False).tolist())
            bounds = [0, *cuts, c_len]
            if len(bounds) - 1 < num_eras:
                num_eras = len(bounds) - 1
                era_labels = era_labels[:num_eras]
            seg_order = (
                rng.permutation(num_eras).tolist() if (num_eras > 1 and trial % 5 == 0) else list(range(num_eras))
            )
            for lbl, seg_i in zip(era_labels, seg_order, strict=True):
                pts = list(range(bounds[seg_i], bounds[seg_i + 1]))
                if use_cal and len(pts) > 2:
                    keep = rng.random(len(pts)) > 0.25
                    if not keep.any():
                        keep[0] = True
                    pts = [p for p, k in zip(pts, keep, strict=True) if k]
                era_cal_slices[lbl] = pts
                src_positions.extend(pts)
                src_eras_list.extend([lbl] * len(pts))

        s = len(src_positions)
        pass_dec_eras = overlap_eras or (num_eras > 1 and use_cal) or bool(rng.integers(0, 2))
        pass_src_eras = num_eras > 1 or pass_dec_eras or bool(rng.integers(0, 2))
        m = int(rng.integers(0, 90))

        dec_pos: list[int] = []
        dec_eras_list: list[object] = []
        active_labels = (
            [era_labels[int(rng.integers(0, num_eras))]] if (num_eras > 1 and trial % 7 == 0) else era_labels
        )
        for _ in range(m):
            lbl = active_labels[int(rng.integers(0, len(active_labels)))]
            if use_cal and (pass_dec_eras or num_eras == 1):
                c_pick = int(rng.integers(0, c_len))
            else:
                pts = era_cal_slices[lbl]
                c_pick = pts[int(rng.integers(0, len(pts)))]
            dec_pos.append(c_pick)
            dec_eras_list.append(lbl)

        def _fmt(
            idxs: list[int],
            *,
            _cal_iso: tuple[str, ...] = cal_iso,
            _cal_days: np.ndarray = cal_days,
            _mode: int = repr_mode,
        ):
            if _mode == 0:
                return tuple(_cal_iso[i] for i in idxs)
            if _mode == 1:
                arr = np.array([_cal_iso[i] for i in idxs], dtype="U10")
                arr.setflags(write=False)
                return arr
            if _mode == 2:
                arr = np.array([_cal_iso[i] for i in idxs], dtype="datetime64[D]")
                arr.setflags(write=False)
                return arr
            arr = _cal_days[idxs].copy()
            arr.setflags(write=False)
            return arr

        src_arg = _fmt(src_positions)
        dec_arg = _fmt(dec_pos)
        cal_arg = _fmt(list(range(c_len))) if use_cal else None
        elig_arg = (rng.random(s) > 0.15) if use_elig else None
        if elig_arg is not None:
            elig_arg.setflags(write=False)
        s_era_arg = (np.array(src_eras_list, dtype=str if use_str_eras else np.int64)) if pass_src_eras else None
        d_era_arg = (
            (np.array(dec_eras_list, dtype=str if use_str_eras else np.int64))
            if (pass_src_eras and pass_dec_eras)
            else None
        )
        if s_era_arg is not None:
            s_era_arg.setflags(write=False)
        if d_era_arg is not None:
            d_era_arg.setflags(write=False)

        win = int(rng.integers(1, 45))
        lag = int(rng.integers(1, 10))
        res = trailing_history_windows(
            src_arg,
            dec_arg,
            window=win,
            lag=lag,
            source_eras=s_era_arg,
            decision_eras=d_era_arg,
            eligible=elig_arg,
            calendar_dates=cal_arg,
        )
        _assert_matches_oracle(
            res,
            src_arg,
            dec_arg,
            window=win,
            lag=lag,
            source_eras=s_era_arg,
            decision_eras=d_era_arg,
            eligible=elig_arg,
            calendar_dates=cal_arg,
        )


def test_torch_free_import_public_api_and_colab_bundle(tmp_path):
    assert history_mod.__all__ == ["HistoryWindows", "trailing_history_windows"]

    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; import bayn_research.intraday.history; assert 'torch' not in sys.modules",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0

    script = tmp_path / "study.py"
    script.write_text("from bayn_research.intraday.history import trailing_history_windows\n", encoding="utf-8")
    buf = io.BytesIO()
    pack_colab_bundle(buf, script, [])
    with zipfile.ZipFile(buf) as archive:
        assert "bayn_research/intraday/history.py" in archive.namelist()
