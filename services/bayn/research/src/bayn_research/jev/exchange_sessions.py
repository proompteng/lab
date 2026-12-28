"""Cached regular-session boundaries shared by IEX ingestion and Jev replay."""

from datetime import date
from functools import lru_cache
from typing import Any

import exchange_calendars as xcals


@lru_cache(maxsize=4)
def _get_exchange_calendar(calendar_name: str = "XNYS") -> Any:
    return xcals.get_calendar(calendar_name)


@lru_cache(maxsize=1024)
def resolve_session_close_minute(session_date: str, calendar_name: str = "XNYS") -> int:
    if not isinstance(session_date, str) or len(session_date) != 10:
        raise ValueError(f"Invalid ISO session_date {session_date!r}; expected YYYY-MM-DD")
    try:
        parsed = date.fromisoformat(session_date)
    except ValueError as exc:
        raise ValueError(f"Invalid ISO session_date {session_date!r}; expected YYYY-MM-DD") from exc
    if parsed.isoformat() != session_date:
        raise ValueError(f"Non-canonical ISO session_date {session_date!r}; expected {parsed.isoformat()!r}")
    cal = _get_exchange_calendar(calendar_name)
    if not cal.is_session(session_date):
        raise ValueError(f"{session_date!r} is not a scheduled {calendar_name} trading session")
    mins = int((cal.session_close(session_date) - cal.session_open(session_date)).total_seconds() // 60)
    if mins <= 0:
        raise ValueError(f"Non-positive session length {mins} for {session_date}")
    return mins
