"""Batch historical Alpaca SIP requests by scheduled XNYS bars, not calendar days."""

from __future__ import annotations

import hashlib
import json
import math
import re
import time
from collections.abc import Callable, Iterable, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import exchange_calendars as xcals
import httpx
from botocore.exceptions import ClientError

from . import _storage
from ._storage import BUCKET, PREFIX, RUN_ID, Artifact, canonical

LIMIT = 10_000
MAX_SYMBOLS = 12
_MAX_BYTES = 8 << 20
FetchPage = Callable[[dict[str, Any]], dict[str, Any]]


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

    def request(self) -> dict[str, Any]:
        last = self.sessions[-1]
        stop = datetime.fromisoformat(last.start) + timedelta(minutes=last.max_bars * self.minutes)
        return {
            "symbols": list(self.symbols),
            "start": self.sessions[0].start,
            "end": (stop - timedelta(seconds=1)).isoformat(),  # Alpaca's end is inclusive.
            "timeframe": f"{self.minutes}Min",
            "limit": LIMIT,
            "feed": "sip",
            "sort": "asc",
            "adjustment": self.adjustment,
            "asof": "-",
        }


def plan_batches(
    symbols: Sequence[str],
    start: str,
    end: str,
    *,
    minutes: int = 5,
    opening_minutes: int | None = None,
    adjustment: str = "all",
) -> Iterator[Batch]:
    """Pack the longest contiguous RTH prefix that fits each array; page through intervening extended hours."""
    if (
        isinstance(symbols, str)
        or not symbols
        or len(set(symbols)) != len(symbols)
        or any(not re.fullmatch(r"[A-Z][A-Z0-9.-]*", s) for s in symbols)
    ):
        raise ValueError("expected unique stock symbols")
    if type(minutes) is not int or minutes not in (1, 5) or adjustment not in ("raw", "all"):
        raise ValueError("use 1 or 5 minute bars and raw or all adjustment")
    if opening_minutes is not None and (
        type(opening_minutes) is not int or not 0 < opening_minutes <= 390 or opening_minutes % minutes
    ):
        raise ValueError("invalid opening window")
    calendar = xcals.get_calendar("XNYS")
    dates = calendar.sessions_in_range(start, end)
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

    for i in range(0, len(symbols), MAX_SYMBOLS):
        group = tuple(symbols[i : i + MAX_SYMBOLS])
        first = count = 0
        for j, session in enumerate(sessions):
            slots = session.max_bars * len(group)
            if count + slots > LIMIT:
                yield Batch(group, tuple(sessions[first:j]), minutes, adjustment)
                first, count = j, 0
            count += slots
        yield Batch(group, tuple(sessions[first:]), minutes, adjustment)


def alpaca_rest(client: httpx.Client) -> FetchPage:
    """Use an explicitly authenticated client. Convert JSON arrays to CSV only at the REST boundary."""

    def fetch(request: dict[str, Any]) -> dict[str, Any]:
        params = {**request, "symbols": ",".join(request["symbols"])}
        response = client.get("https://data.alpaca.markets/v2/stocks/bars", params=params, follow_redirects=False)
        response.raise_for_status()
        return response.json()

    return fetch


def _retry(fetch: FetchPage, request: dict[str, Any]) -> dict[str, Any]:
    for attempt in range(5):
        delay = 2**attempt
        try:
            return fetch(request)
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
    seen: set[str] = set()
    request = batch.request()
    while True:
        page = _retry(fetch, request)
        if "next_page_token" not in page and sum(map(len, page["bars"].values())) >= LIMIT:
            raise ValueError("full response without pagination metadata")
        for symbol, bars in page["bars"].items():
            if symbol not in rows:
                raise ValueError("unexpected symbol")
            for bar in bars:
                stamp = datetime.fromisoformat(bar["t"])
                if stamp.utcoffset() is None:
                    raise ValueError("bar timestamp must be offset-aware")
                stamp = stamp.astimezone(UTC)
                session = schedule.get(stamp.date().isoformat())
                if session is None:
                    continue
                start, count = session
                index, remainder = divmod((stamp - start).total_seconds(), batch.minutes * 60)
                if not 0 <= index < count:
                    continue
                if remainder or (rows[symbol] and stamp <= datetime.fromisoformat(rows[symbol][-1]["t"])):
                    raise ValueError("off-grid, duplicate or out-of-order SIP bar")
                values = [bar[k] for k in ("o", "h", "l", "c", "vw", "v")]
                if (
                    not all(type(x) in (float, int) and math.isfinite(x) for x in values)
                    or min(values[:-1]) <= 0
                    or bar["v"] < 0
                    or not bar["l"] <= bar["o"] <= bar["h"]
                    or not bar["l"] <= bar["c"] <= bar["h"]
                ):
                    raise ValueError("invalid SIP price or volume")
                rows[symbol].append({**bar, "t": stamp.isoformat()})
        token = page.get("next_page_token")
        if token is None:
            return rows
        if not isinstance(token, str) or not token or token in seen:
            raise ValueError("invalid or repeated page token")
        seen.add(token)
        request = {**request, "page_token": token}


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
        if (
            not 1 <= len(batch.symbols) <= MAX_SYMBOLS
            or not batch.sessions
            or sum(s.max_bars for s in batch.sessions) * len(batch.symbols) > LIMIT
        ):
            raise ValueError("empty or oversized SIP batch")
        expected = plan_batches(
            batch.symbols,
            batch.sessions[0].date,
            batch.sessions[-1].date,
            minutes=batch.minutes,
            opening_minutes=max(s.max_bars for s in batch.sessions) * batch.minutes,
            adjustment=batch.adjustment,
        )
        if tuple(expected) != (batch,):
            raise ValueError("batch does not follow the XNYS schedule")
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
            ref = Artifact(PREFIX + key, head["Metadata"]["sha256"])
            raw, _ = _storage.read(s3, ref, limit=_MAX_BYTES)
            if json.loads(raw)["plan"] != plan:
                raise ValueError("checkpoint request mismatch")
            return ref
        raw = canonical({"plan": plan, "bars": _bars(batch, fetch_page)})
        if len(raw) > _MAX_BYTES:
            raise ValueError("oversized panel checkpoint")
        return _storage.publish(s3, key, raw)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(run, batches))
