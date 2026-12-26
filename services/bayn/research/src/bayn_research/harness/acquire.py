"""Batch historical Alpaca IEX or SIP requests by scheduled XNYS bars, not calendar days."""

from __future__ import annotations

import hashlib
import json
import math
import re
import time
from collections.abc import Callable, Iterable, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal

import exchange_calendars as xcals
import httpx
from botocore.exceptions import ClientError

from . import _storage
from ._storage import BUCKET, PREFIX, RUN_ID, Artifact, canonical

LIMIT = 10_000
MAX_SYMBOLS = 12
_MAX_BYTES = 8 << 20
FEEDS: tuple[Literal["iex", "sip"], ...] = ("iex", "sip")
Feed = Literal["iex", "sip"]
FetchPage = Callable[[dict[str, Any]], dict[str, Any]]
_ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_SYMBOL_RE = re.compile(r"[A-Z][A-Z0-9.-]*")


class MissingCoverageError(ValueError):
    """Raised when a batch has zero scheduled bars."""


def _validate_iso_date(value: Any, *, field: str) -> str:
    if type(value) is str and _ISO_DATE.fullmatch(value):
        try:
            if date.fromisoformat(value).isoformat() == value:
                return value
        except ValueError:
            pass
    raise ValueError(f"{field} must be a canonical YYYY-MM-DD date string")


def _validate_symbols(symbols: Any) -> tuple[str, ...]:
    if (
        isinstance(symbols, str)
        or not isinstance(symbols, Sequence)
        or not symbols
        or any(type(s) is not str or not _SYMBOL_RE.fullmatch(s) for s in symbols)
        or len(set(symbols)) != len(symbols)
    ):
        raise ValueError("expected unique stock symbols")
    return tuple(symbols)


def _require_coverage(batch: Batch, rows: Any, *, raw_bars_seen: int = 0) -> None:
    if not isinstance(rows, dict) or any(not isinstance(bars, list) for bars in rows.values()):
        raise ValueError("malformed checkpoint bars")
    if not any(rows.values()):
        detail = f" (filtered {raw_bars_seen} out-of-session bars)" if raw_bars_seen else ""
        raise MissingCoverageError(
            f"missing {batch.feed} coverage: no scheduled bars for "
            f"{batch.sessions[0].date}..{batch.sessions[-1].date} ({len(batch.symbols)} symbols){detail}"
        )


def _validate_feed(feed: Any) -> Feed:
    if type(feed) is str:
        if feed == "iex":
            return "iex"
        if feed == "sip":
            return "sip"
    raise ValueError("feed must be 'iex' or 'sip'")


def _validate_and_normalize_bar(
    batch: Batch,
    schedule: dict[str, tuple[datetime, int]],
    bar: Any,
    prev_stamp: datetime | None,
    *,
    allow_out_of_session: bool,
) -> tuple[dict[str, Any], datetime] | None:
    if not isinstance(bar, dict):
        raise ValueError(f"malformed {batch.feed} bar")
    raw_t = bar.get("t")
    if type(raw_t) is not str:
        raise ValueError("bar timestamp must be an ISO-8601 string")
    # fromisoformat truncates nanoseconds, potentially moving a late tick onto the exact grid.
    if re.search(r"[.,][0-9]{6}[0-9]*[1-9]", raw_t):
        raise ValueError(f"off-grid {batch.feed} bar")
    stamp = datetime.fromisoformat(raw_t)
    if stamp.utcoffset() is None:
        raise ValueError("bar timestamp must be offset-aware")
    stamp = stamp.astimezone(UTC)
    session = schedule.get(stamp.date().isoformat())
    if session is None:
        if allow_out_of_session:
            return None
        raise ValueError(f"out-of-session {batch.feed} bar in checkpoint")
    start, count = session
    index, remainder = divmod((stamp - start).total_seconds(), batch.minutes * 60)
    if not 0 <= index < count:
        if allow_out_of_session:
            return None
        raise ValueError(f"out-of-session {batch.feed} bar in checkpoint")
    if remainder or (prev_stamp is not None and stamp <= prev_stamp):
        raise ValueError(f"off-grid, duplicate or out-of-order {batch.feed} bar")
    for field in ("o", "h", "l", "c", "vw", "v"):
        if field not in bar:
            raise ValueError(f"invalid {batch.feed} price or volume")
    values = [bar[k] for k in ("o", "h", "l", "c", "vw", "v")]
    if (
        not all(type(x) in (float, int) and math.isfinite(x) for x in values)
        or min(values[:-1]) <= 0
        or bar["v"] < 0
        or not bar["l"] <= bar["o"] <= bar["h"]
        or not bar["l"] <= bar["c"] <= bar["h"]
    ):
        raise ValueError(f"invalid {batch.feed} price or volume")
    return {**bar, "t": stamp.isoformat()}, stamp


def _validate_checkpoint_bars(batch: Batch, rows: Any) -> None:
    if not isinstance(rows, dict) or set(rows) != set(batch.symbols):
        raise ValueError("malformed checkpoint bars")
    if any(not isinstance(bars, list) for bars in rows.values()):
        raise ValueError("malformed checkpoint bars")
    schedule = {s.date: (datetime.fromisoformat(s.start), s.max_bars) for s in batch.sessions}
    for bars in rows.values():
        prev_stamp: datetime | None = None
        for bar in bars:
            validated = _validate_and_normalize_bar(batch, schedule, bar, prev_stamp, allow_out_of_session=False)
            assert validated is not None
            _, prev_stamp = validated
    _require_coverage(batch, rows)


def _copy_request(request: dict[str, Any]) -> dict[str, Any]:
    copied = dict(request)
    if isinstance(copied.get("symbols"), list):
        copied["symbols"] = list(copied["symbols"])
    return copied


@dataclass(frozen=True)
class Session:
    date: str
    start: str
    max_bars: int


@dataclass(frozen=True)
class Batch:
    symbols: tuple[str, ...]
    sessions: tuple[Session, ...]
    minutes: int
    adjustment: str
    feed: Feed
    symbol_asof: str

    def __post_init__(self) -> None:
        _validate_iso_date(self.symbol_asof, field="symbol_asof")

    def request(self) -> dict[str, Any]:
        feed = _validate_feed(self.feed)
        symbol_asof = _validate_iso_date(self.symbol_asof, field="symbol_asof")
        last = self.sessions[-1]
        stop = datetime.fromisoformat(last.start) + timedelta(minutes=last.max_bars * self.minutes)
        return {
            "symbols": list(self.symbols),
            "start": self.sessions[0].start,
            "end": (stop - timedelta(seconds=1)).isoformat(),  # Alpaca's end is inclusive.
            "timeframe": f"{self.minutes}Min",
            "limit": LIMIT,
            "feed": feed,
            "sort": "asc",
            "adjustment": self.adjustment,
            "asof": symbol_asof,
        }


def plan_batches(
    symbols: Sequence[str],
    start: str,
    end: str,
    *,
    feed: Feed,
    symbol_asof: str,
    minutes: int = 5,
    opening_minutes: int | None = None,
    adjustment: str = "all",
) -> Iterator[Batch]:
    """Pack the longest contiguous RTH prefix that fits each array; page through intervening extended hours.

    ``symbol_asof`` is a required canonical ``YYYY-MM-DD`` symbol-identity anchor forwarded as Alpaca
    ``asof``. It must be an externally verified date on which the requested ticker(s) identify the
    intended entities, and is not a guarantee of historical coverage or survivorship-free listings
    (tickers absent on that date can still fall back to literal lookup); pre-known universe
    membership and symbol availability must be independently verified.
    """
    validated_feed = _validate_feed(feed)
    validated_asof = _validate_iso_date(symbol_asof, field="symbol_asof")
    validated_start = _validate_iso_date(start, field="start")
    validated_end = _validate_iso_date(end, field="end")
    if validated_start > validated_end:
        raise ValueError("start must be <= end")
    symbol_tuple = _validate_symbols(symbols)
    if (
        type(minutes) is not int
        or minutes not in (1, 5)
        or type(adjustment) is not str
        or adjustment not in ("raw", "all")
    ):
        raise ValueError("use 1 or 5 minute bars and raw or all adjustment")
    if opening_minutes is not None and (
        type(opening_minutes) is not int or not 0 < opening_minutes <= 390 or opening_minutes % minutes
    ):
        raise ValueError("invalid opening window")
    calendar = xcals.get_calendar("XNYS")
    dates = calendar.sessions_in_range(validated_start, validated_end)
    if not len(dates):
        raise ValueError("no XNYS sessions in requested range")
    sessions = []
    for day, row in calendar.schedule.loc[dates].iterrows():
        length = int((row.close - row.open).total_seconds() / 60)
        if length not in (210, 390):
            raise ValueError(f"unexpected XNYS session length on {day}")
        sessions.append(
            Session(day.date().isoformat(), row.open.isoformat(), min(length, opening_minutes or 390) // minutes)
        )

    def _batches() -> Iterator[Batch]:
        for i in range(0, len(symbol_tuple), MAX_SYMBOLS):
            group = symbol_tuple[i : i + MAX_SYMBOLS]
            first = count = 0
            for j, session in enumerate(sessions):
                slots = session.max_bars * len(group)
                if count + slots > LIMIT:
                    yield Batch(group, tuple(sessions[first:j]), minutes, adjustment, validated_feed, validated_asof)
                    first, count = j, 0
                count += slots
            yield Batch(group, tuple(sessions[first:]), minutes, adjustment, validated_feed, validated_asof)

    return _batches()


def alpaca_rest(client: httpx.Client) -> FetchPage:
    """Use an explicitly authenticated client. Convert JSON arrays to CSV only at the REST boundary."""

    def fetch(request: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(request, dict):
            raise ValueError("request must be a mapping")
        feed = _validate_feed(request.get("feed"))
        asof = _validate_iso_date(request.get("asof"), field="asof")
        symbols = _validate_symbols(request.get("symbols"))
        params = {**request, "feed": feed, "asof": asof, "symbols": ",".join(symbols)}
        response = client.get("https://data.alpaca.markets/v2/stocks/bars", params=params, follow_redirects=False)
        response.raise_for_status()
        return response.json()

    return fetch


def _retry(fetch: FetchPage, request: dict[str, Any]) -> dict[str, Any]:
    for attempt in range(5):
        delay = 2**attempt
        try:
            return fetch(_copy_request(request))
        except (httpx.TransportError, TimeoutError, ConnectionError):
            if attempt == 4:
                raise
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            if attempt == 4 or (status not in (408, 429) and status < 500):
                raise
            after = exc.response.headers.get("Retry-After", "")
            if after.isdigit():
                delay = max(delay, int(after))
        time.sleep(delay)
    raise AssertionError("unreachable")


def _bars(batch: Batch, fetch: FetchPage) -> dict[str, list[dict]]:
    schedule = {s.date: (datetime.fromisoformat(s.start), s.max_bars) for s in batch.sessions}
    rows: dict[str, list[dict]] = {s: [] for s in batch.symbols}
    prev_stamps: dict[str, datetime | None] = dict.fromkeys(batch.symbols)
    seen: set[str] = set()
    raw_bars_seen = 0
    base_request = batch.request()
    request = base_request
    while True:
        page = _retry(fetch, request)
        if not isinstance(page, dict) or "bars" not in page:
            raise ValueError("malformed bars response")
        page_bars = {} if page["bars"] is None else page["bars"]
        if not isinstance(page_bars, dict) or any(not isinstance(bars, list) for bars in page_bars.values()):
            raise ValueError("malformed bars response")
        if "next_page_token" not in page and sum(map(len, page_bars.values())) >= LIMIT:
            raise ValueError("full response without pagination metadata")
        for symbol, bars in page_bars.items():
            if symbol not in rows:
                raise ValueError("unexpected symbol")
            raw_bars_seen += len(bars)
            for bar in bars:
                validated = _validate_and_normalize_bar(
                    batch,
                    schedule,
                    bar,
                    prev_stamps[symbol],
                    allow_out_of_session=True,
                )
                if validated is None:
                    continue
                normalized, stamp = validated
                rows[symbol].append(normalized)
                prev_stamps[symbol] = stamp
        token = page.get("next_page_token")
        if token is None:
            _require_coverage(batch, rows, raw_bars_seen=raw_bars_seen)
            return rows
        if not isinstance(token, str) or not token or token in seen:
            raise ValueError("invalid or repeated page token")
        seen.add(token)
        request = {**base_request, "page_token": token}


def acquire(
    run_id: str,
    batches: Iterable[Batch],
    fetch_page: FetchPage,
    *,
    workers: int = 4,
) -> list[Artifact]:
    """Resume a private acquisition by exact request and schedule. Do not roll missing observations forward."""
    batches = tuple(batches)
    if not RUN_ID.fullmatch(run_id) or type(workers) is not int or not 1 <= workers <= 8 or not batches:
        raise ValueError("expected a run ID, batches and 1..8 workers")
    # A resumed plan may have been serialized or repartitioned. Check every window
    # against the exchange, including short closes, before dispatching any workers.
    for batch in batches:
        if not isinstance(batch, Batch):
            raise ValueError("expected Batch instances")
        _validate_feed(batch.feed)
        _validate_iso_date(batch.symbol_asof, field="symbol_asof")
        if type(batch.symbols) is not tuple or type(batch.sessions) is not tuple:
            raise ValueError("batch symbols and sessions must be tuples")
        if any(
            type(s) is not Session or type(s.date) is not str or type(s.start) is not str or type(s.max_bars) is not int
            for s in batch.sessions
        ):
            raise ValueError("batch contains malformed Session entry")
        if (
            not 1 <= len(batch.symbols) <= MAX_SYMBOLS
            or not batch.sessions
            or sum(s.max_bars for s in batch.sessions) * len(batch.symbols) > LIMIT
        ):
            raise ValueError("empty or oversized batch")
        expected = plan_batches(
            batch.symbols,
            batch.sessions[0].date,
            batch.sessions[-1].date,
            feed=batch.feed,
            symbol_asof=batch.symbol_asof,
            minutes=batch.minutes,
            opening_minutes=max(s.max_bars for s in batch.sessions) * batch.minutes,
            adjustment=batch.adjustment,
        )
        if tuple(expected) != (batch,):
            raise ValueError("batch does not follow the XNYS schedule")
    if len({batch.feed for batch in batches}) != 1:
        raise ValueError("batches in one acquisition must share one feed")
    if len({batch.symbol_asof for batch in batches}) != 1:
        raise ValueError("batches in one acquisition must share one symbol_asof")
    s3 = _storage.client()

    def run(batch: Batch) -> Artifact:
        plan = {"request": batch.request(), "sessions": [asdict(s) for s in batch.sessions]}
        key = f"bayn-research/acquisition/{run_id}/{hashlib.sha256(canonical(plan)).hexdigest()}.json"
        try:
            head = s3.head_object(Bucket=BUCKET, Key=key)
        except ClientError as exc:
            if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 404:
                raise
        else:
            metadata = head.get("Metadata") if isinstance(head, dict) else None
            digest = metadata.get("sha256") if isinstance(metadata, dict) else None
            if type(digest) is not str:
                raise ValueError("checkpoint metadata missing sha256")
            ref = Artifact(PREFIX + key, digest)
            raw, _ = _storage.read(s3, ref, limit=_MAX_BYTES)
            payload = json.loads(raw)
            if not isinstance(payload, dict) or set(payload) != {"plan", "bars"}:
                raise ValueError("malformed checkpoint payload")
            # Python equality conflates integer and floating session counts.
            if canonical(payload["plan"]) != canonical(plan):
                raise ValueError("checkpoint request mismatch")
            _validate_checkpoint_bars(batch, payload["bars"])
            return ref
        raw = canonical({"plan": plan, "bars": _bars(batch, fetch_page)})
        if len(raw) > _MAX_BYTES:
            raise ValueError("oversized panel checkpoint")
        return _storage.publish(s3, key, raw)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(run, batches))
