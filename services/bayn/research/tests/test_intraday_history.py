from __future__ import annotations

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

INT64_MAX = int(np.iinfo(np.int64).max)


def _xnys_dates(start: str, end: str) -> tuple[str, ...]:
    return tuple(xcals.get_calendar("XNYS").sessions_in_range(start, end).strftime("%Y-%m-%d"))


def _loop_oracle(
    source_dates,
    decision_dates,
    *,
    window: int,
    lag: int,
    eligible=None,
    era_reset=None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Independent pure-Python loop oracle directly encoding the specification."""
    src_list = source_dates.tolist() if isinstance(source_dates, np.ndarray) else list(source_dates)
    dec_list = decision_dates.tolist() if isinstance(decision_dates, np.ndarray) else list(decision_dates)
    pos_by_date = {d: i for i, d in enumerate(src_list)}
    s, m = len(src_list), len(dec_list)
    elig = [True] * s if eligible is None else [bool(v) for v in eligible]
    reset = [False] * s if era_reset is None else [bool(v) for v in era_reset]

    floor = [0] * s
    cur = 0
    for i in range(s):
        if reset[i]:
            cur = i
        floor[i] = cur

    indices = np.zeros((m, window), dtype=np.int64)
    valid = np.zeros((m, window), dtype=np.bool_)
    dec_idx = np.empty(m, dtype=np.int64)
    for q, d in enumerate(dec_list):
        t = pos_by_date[d]
        dec_idx[q] = t
        era_start = floor[t]
        for slot in range(window):
            cand = t - lag - window + 1 + slot
            if cand >= era_start and elig[cand]:
                indices[q, slot] = cand
                valid[q, slot] = True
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
    assert (res.indices >= 0).all() and (res.indices[~res.valid] == 0).all()


def test_window_120_lag_2_exact_positions_and_no_negative_wraparound():
    dates = _xnys_dates("2019-01-02", "2020-12-31")
    assert len(dates) == 505
    decisions = [dates[0], dates[1], dates[2], dates[60], dates[120], dates[121], dates[-1]]
    res = trailing_history_windows(dates, decisions, window=120, lag=2)
    _assert_matches_oracle(res, dates, decisions, window=120, lag=2)

    assert res.decision_index.tolist() == [0, 1, 2, 60, 120, 121, 504]
    assert res.counts.tolist() == [0, 0, 1, 59, 119, 120, 120]
    assert not res.valid[2, :119].any() and res.valid[2, 119] and res.indices[2, 119] == 0
    assert not res.valid[3, :61].any() and res.indices[3, 61:].tolist() == list(range(59))
    assert not res.valid[4, 0] and res.indices[4, 0] == 0 and res.indices[4, 1:].tolist() == list(range(119))
    assert res.valid[5].all() and res.indices[5].tolist() == list(range(120))
    assert res.valid[6].all() and res.indices[6].tolist() == list(range(383, 503))

    # Poisoning the final future row (-1) never leaks into early rows via wraparound.
    values = np.arange(len(dates), dtype=np.float64)
    values[-1] = np.nan
    assert np.isfinite(np.where(res.valid, values[res.indices], 0.0)).all()


def test_early_late_445_753_warmups_60_505_and_cross_era_warmup_isolation():
    dates_1258 = _xnys_dates("2019-01-02", "2023-12-29")
    early_feed, late_feed = dates_1258[:505], dates_1258
    early_scored, late_scored = early_feed[60:], late_feed[505:]
    assert len(early_scored) == 445 and len(late_scored) == 753
    assert early_feed[60] == early_scored[0] and late_feed[60] != late_scored[0] and late_feed[505] == late_scored[0]

    # Separate feeds with different warmup lengths (60 vs 505) align by exact date without hard-coded offsets.
    w_early = trailing_history_windows(early_feed, early_scored, window=120, lag=2)
    w_late = trailing_history_windows(late_feed, late_scored, window=120, lag=2)
    _assert_matches_oracle(w_early, early_feed, early_scored, window=120, lag=2)
    _assert_matches_oracle(w_late, late_feed, late_scored, window=120, lag=2)
    assert w_early.counts[0] == 59 and w_early.counts[61] == 120 and (w_late.counts == 120).all()
    assert w_late.decision_index[0] == 505 and w_late.indices[0].tolist() == list(range(384, 504))

    # Single ordered 1258-session calendar with era reset at 505 isolates Era 1 from unrequested Era 0 (incl. warmups).
    reset_505 = np.zeros(len(dates_1258), dtype=np.bool_)
    reset_505[505] = True
    w_both = trailing_history_windows(dates_1258, early_scored + late_scored, window=120, lag=2, era_reset=reset_505)
    _assert_matches_oracle(w_both, dates_1258, early_scored + late_scored, window=120, lag=2, era_reset=reset_505)
    assert w_both.counts[445:448].tolist() == [0, 0, 1] and w_both.indices[447, 119] == 505
    assert (w_both.indices[:445][w_both.valid[:445]] < 505).all()
    assert (w_both.indices[445:][w_both.valid[445:]] >= 505).all()

    w_only_late = trailing_history_windows(dates_1258, late_scored, window=120, lag=2, era_reset=reset_505)
    assert np.array_equal(w_only_late.indices, w_both.indices[445:])
    assert np.array_equal(w_only_late.valid, w_both.valid[445:])

    # Non-overlapping global calendar with Era 0 (60+445=505) followed by Era 1 (505 warmup + 753 scored = 1258).
    dates_1763 = _xnys_dates("2016-12-28", "2023-12-29")
    assert len(dates_1763) == 1763
    reset_global = np.zeros(len(dates_1763), dtype=np.bool_)
    reset_global[505] = True
    scored_global = dates_1763[60:505] + dates_1763[1010:]
    w_global = trailing_history_windows(dates_1763, scored_global, window=120, lag=2, era_reset=reset_global)
    _assert_matches_oracle(w_global, dates_1763, scored_global, window=120, lag=2, era_reset=reset_global)
    assert (w_global.indices[:445][w_global.valid[:445]] < 505).all()
    assert (w_global.indices[445:][w_global.valid[445:]] >= 505).all() and (w_global.counts[445:] == 120).all()


def test_irregular_calendar_missing_observations_no_compaction_or_rounding():
    # Real irregular XNYS calendar with weekends, Thanksgiving (2018-11-22), and Bush closure (2018-12-05).
    cal = _xnys_dates("2018-11-15", "2019-01-15")
    assert "2018-11-22" not in cal and "2018-12-05" not in cal and "2018-12-25" not in cal

    for bad_date in ("2018-11-22", "2018-12-05", "2018-12-08", "2018-12-25", "2018-11-14", "2019-01-16"):
        with pytest.raises(ValueError, match="exact source_dates"):
            trailing_history_windows(cal, [bad_date], window=5, lag=2)

    elig = np.ones(len(cal), dtype=np.bool_)
    elig[[3, 7, 8, 12]] = False
    res = trailing_history_windows(cal, [cal[15]], window=10, lag=2, eligible=elig)
    _assert_matches_oracle(res, cal, [cal[15]], window=10, lag=2, eligible=elig)
    assert res.valid[0].tolist() == [True, True, True, False, False, True, True, True, False, True]
    assert res.indices[0].tolist() == [4, 5, 6, 0, 0, 9, 10, 11, 0, 13]

    # Shifting holes front -> middle -> back never compacts neighboring scheduled slots.
    for hole_slots in ([0, 1], [4, 5], [8, 9]):
        e_shift = np.ones(len(cal), dtype=np.bool_)
        e_shift[[4 + s for s in hole_slots]] = False
        r = trailing_history_windows(cal, [cal[15]], window=10, lag=2, eligible=e_shift)
        for s in range(10):
            assert (not r.valid[0, s] and r.indices[0, s] == 0) if s in hole_slots else (r.indices[0, s] == 4 + s)


def test_adversarial_future_mutations_within_window_reordering_and_offline_example():
    rng = np.random.default_rng(20261213)
    dates = _xnys_dates("2019-01-02", "2023-12-29")
    s = len(dates)
    reset = np.zeros(s, dtype=np.bool_)
    reset[505] = True
    elig = rng.random(s) > 0.08
    labels = rng.normal(0.0, 0.02, size=s)
    labels[0] = np.nan
    labels[rng.random(s) < 0.05] = np.nan

    decisions = list(dates[60:505]) + list(dates[505:])
    base_w = trailing_history_windows(dates, decisions, window=120, lag=2, eligible=elig, era_reset=reset)

    def _era_pooled_mean(w: HistoryWindows, lbl: np.ndarray) -> np.ndarray:
        pooled = lbl[w.indices]
        mask = w.valid & np.isfinite(pooled)
        cnt = mask.sum(axis=1)
        return np.divide(
            np.where(mask, pooled, 0.0).sum(axis=1),
            cnt,
            out=np.full(len(w.decision_index), np.nan, dtype=np.float64),
            where=cnt > 0,
        )

    base_mean = _era_pooled_mean(base_w, labels)
    # Match offline era-pooled example against independent pure-Python reference loop.
    ref = np.full(len(decisions), np.nan, dtype=np.float64)
    for i, d in enumerate(decisions):
        t = dates.index(d)
        era_start = 505 if t >= 505 else 0
        vals = [labels[p] for p in range(t - 121, t - 1) if p >= era_start and elig[p] and np.isfinite(labels[p])]
        if vals:
            ref[i] = float(np.mean(vals))
    np.testing.assert_allclose(base_mean, ref, rtol=0.0, atol=1e-15, equal_nan=True)

    # Future mutations (>= t - lag + 1, incl. t-1, t, >t, and the other era + its warmup) leave decision q unchanged.
    for q in (0, 1, 61, 444, 445, 446, 447, 566, 1197):
        t = int(base_w.decision_index[q])
        cut = t - 1
        other_era = np.arange(s) < 505 if t >= 505 else np.arange(s) >= 505
        mut_labels = labels.copy()
        mut_labels[cut:] = rng.uniform(-1e6, 1e6, size=s - cut)
        mut_labels[t], mut_labels[-1] = np.inf, -np.inf
        mut_labels[other_era] = np.nan
        mut_elig = elig.copy()
        mut_elig[cut:] = ~mut_elig[cut:]
        mut_elig[other_era] = ~mut_elig[other_era]
        mut_w = trailing_history_windows(dates, decisions, window=120, lag=2, eligible=mut_elig, era_reset=reset)
        assert np.array_equal(mut_w.indices[q], base_w.indices[q]) and np.array_equal(mut_w.valid[q], base_w.valid[q])
        np.testing.assert_array_equal(_era_pooled_mean(mut_w, mut_labels)[q], base_mean[q])

    # Appending future dates never mutates any existing decision's window.
    future = _xnys_dates("2024-01-02", "2024-03-28")
    ext_w = trailing_history_windows(
        dates + future,
        decisions,
        window=120,
        lag=2,
        eligible=np.r_[elig, np.ones(len(future), dtype=np.bool_)],
        era_reset=np.r_[reset, np.zeros(len(future), dtype=np.bool_)],
    )
    assert np.array_equal(ext_w.indices, base_w.indices) and np.array_equal(ext_w.valid, base_w.valid)

    # Changing order strictly within a valid window updates order-sensitive decay while preserving pooled mean.
    probe = 200
    valid_slots = base_w.valid[probe]
    valid_idx = base_w.indices[probe, valid_slots]
    assert np.all(np.diff(valid_idx) > 0)
    finite_labels = np.where(np.isfinite(labels), labels, 0.05)
    decay = np.exp(-np.arange(120, dtype=np.float64)[::-1] / 30.0)
    rev_labels = finite_labels.copy()
    rev_labels[valid_idx] = finite_labels[valid_idx[::-1]]
    orig_v = np.where(valid_slots, finite_labels[base_w.indices[probe]], 0.0)
    rev_v = np.where(valid_slots, rev_labels[base_w.indices[probe]], 0.0)
    assert abs(float(rev_v @ decay) - float(orig_v @ decay)) > 1e-4
    assert np.isclose(float(rev_v.sum() / base_w.counts[probe]), float(orig_v.sum() / base_w.counts[probe]), atol=1e-13)

    # Shuffling/duplicating decision_dates matches unpermuted rows bit-for-bit.
    perm = rng.permutation(len(decisions))
    perm_w = trailing_history_windows(
        dates, [decisions[i] for i in perm], window=120, lag=2, eligible=elig, era_reset=reset
    )
    assert np.array_equal(perm_w.indices, base_w.indices[perm])
    assert np.array_equal(perm_w.valid, base_w.valid[perm])
    assert np.array_equal(perm_w.decision_index, base_w.decision_index[perm])


_D1 = ["2024-01-02"]
_D2 = ["2024-01-02", "2024-01-03"]


@pytest.mark.parametrize(
    ("src", "dec", "extra", "pattern"),
    [
        (_D1, _D1, {"window": 0}, "window"),
        (_D1, _D1, {"window": True}, "window"),
        (_D1, _D1, {"lag": 0}, "lag"),
        (_D1, _D1, {"lag": -1}, "lag"),
        (_D1, _D1, {"lag": 1.0}, "lag"),
        (_D1, _D1, {"window": 3, "lag": INT64_MAX - 1}, "range"),
        ("2024-01-02", _D1, {}, "1D"),
        (b"2024-01-02", _D1, {}, "1D"),
        (np.array([19724, 19725]), [19724], {}, "unicode"),
        ([19724, 19725], [19724], {}, "YYYY-MM-DD"),
        (np.array(_D1, dtype="datetime64[D]"), _D1, {}, "unicode"),
        (np.array(_D1, dtype=object), _D1, {}, "unicode"),
        (np.ma.array(_D1), _D1, {}, "1D"),
        (np.array([_D1]), _D1, {}, "unicode"),
        (["2024-1-2"], ["2024-1-2"], {}, "YYYY-MM-DD"),
        (["2024-01"], ["2024-01"], {}, "YYYY-MM-DD"),
        (["2024-01-02T00:00:00"], _D1, {}, "YYYY-MM-DD"),
        ([" 2024-01-02"], _D1, {}, "YYYY-MM-DD"),
        (["2024-02-30"], ["2024-02-30"], {}, "YYYY-MM-DD"),
        (["2024-01-03", "2024-01-02"], _D1, {}, "strictly increasing"),
        (["2024-01-02", "2024-01-02"], _D1, {}, "strictly increasing"),
        ([], _D1, {}, "empty"),
        (_D2, _D1, {"eligible": [1, 1]}, "booleans"),
        (_D2, _D1, {"eligible": np.array([1, 1])}, "boolean"),
        (_D2, _D1, {"eligible": [True]}, "length"),
        (_D2, _D1, {"era_reset": [0, 1]}, "booleans"),
        (_D2, _D1, {"era_reset": [False]}, "length"),
    ],
)
def test_rejects_malformed_ambiguous_and_unsupported_inputs(src, dec, extra, pattern):
    params = {"window": 1, "lag": 1, **extra}
    with pytest.raises(ValueError, match=pattern):
        trailing_history_windows(src, dec, **params)


def test_randomized_loop_oracle_parity_and_edge_bounds():
    rng = np.random.default_rng(2026121304)
    base_cal = _xnys_dates("2018-01-02", "2023-12-29")

    # Empty source/decisions, huge lag near int64 max, and big-endian read-only unicode arrays.
    e0 = trailing_history_windows([], [], window=4, lag=2)
    assert e0.indices.shape == (0, 4) and e0.valid.shape == (0, 4) and e0.decision_index.shape == (0,)
    e1 = trailing_history_windows(base_cal[:5], [], window=4, lag=2)
    assert e1.indices.shape == (0, 4)
    w_huge = trailing_history_windows(base_cal[:6], base_cal[2:5], window=5, lag=INT64_MAX - 5)
    assert not w_huge.valid.any() and (w_huge.indices == 0).all()
    u_be = np.array(base_cal[:10], dtype=">U10")
    u_be.setflags(write=False)
    _assert_matches_oracle(
        trailing_history_windows(u_be, u_be[[7, 2, 7]], window=4, lag=2), u_be, u_be[[7, 2, 7]], window=4, lag=2
    )

    for trial in range(100):
        s = int(rng.integers(5, 240))
        start = int(rng.integers(0, len(base_cal) - s))
        src_tuple = base_cal[start : start + s]
        src_arg = np.array(src_tuple, dtype="U10") if trial % 2 else src_tuple
        if isinstance(src_arg, np.ndarray):
            src_arg.setflags(write=False)

        m = int(rng.integers(0, 90))
        dec_idx = rng.integers(0, s, size=m)
        dec_list = [src_tuple[i] for i in dec_idx]
        dec_arg = np.array(dec_list, dtype="U10") if trial % 3 == 0 else dec_list
        if isinstance(dec_arg, np.ndarray):
            dec_arg.setflags(write=False)

        elig = (rng.random(s) > 0.15) if bool(rng.integers(0, 2)) else None
        reset = np.zeros(s, dtype=np.bool_) if bool(rng.integers(0, 2)) else None
        if reset is not None:
            k = int(rng.integers(0, min(6, s)))
            if k:
                reset[rng.choice(s, size=k, replace=False)] = True
            reset.setflags(write=False)
        if elig is not None:
            elig.setflags(write=False)

        win, lag = int(rng.integers(1, 50)), int(rng.integers(1, 10))
        res = trailing_history_windows(src_arg, dec_arg, window=win, lag=lag, eligible=elig, era_reset=reset)
        _assert_matches_oracle(res, src_arg, dec_arg, window=win, lag=lag, eligible=elig, era_reset=reset)


def test_torch_free_import_public_api_and_colab_bundle(tmp_path):
    assert history_mod.__all__ == ["HistoryWindows", "trailing_history_windows"]
    proc = subprocess.run(
        [sys.executable, "-c", "import sys; import bayn_research.intraday.history; assert 'torch' not in sys.modules"],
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
