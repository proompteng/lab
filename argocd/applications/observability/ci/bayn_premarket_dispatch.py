"""Trigger BAYN premarket workflow_dispatch on main during the 08:45 ET window."""

from __future__ import annotations

import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

REPOSITORY = "proompteng/lab"
WORKFLOW_FILE = "bayn-premarket.yml"
REF = "main"
MODE = "preopen"
DIAGNOSTIC_TITLE = "BAYN premarket (diagnostic)"
DISPATCH_HOUR = 8
DISPATCH_MINUTE = 45
EARLY_SKEW_SECONDS = 5
CUTOFF_HOUR = 9
CUTOFF_MINUTE = 15
SLOT_LOOKBACK_SECONDS = 60
ATTEMPT_LOOKBACK_SECONDS = 30
REQUEST_TIMEOUT_SECONDS = 15
MAX_DISPATCH_ATTEMPTS = 4
RETRY_BACKOFF_SECONDS = (5, 10, 20)
MAX_RETRY_AFTER_SECONDS = 30
CONFIRM_ATTEMPTS = 4
CONFIRM_DELAY_SECONDS = 3
API_BASE = (
    f"https://api.github.com/repos/{REPOSITORY}/actions/workflows/{WORKFLOW_FILE}"
)
ACTIVE_STATUSES = frozenset(
    {"queued", "in_progress", "waiting", "pending", "requested"}
)
PERMANENT_HTTP_STATUSES = frozenset({400, 401, 403, 404, 422})


class _UsEasternTz(dt.tzinfo):
    """Deterministic America/New_York tzinfo fallback when system tzdata is absent."""

    _EST = dt.timedelta(hours=-5)
    _EDT = dt.timedelta(hours=-4)

    @staticmethod
    def _nth_sunday(year: int, month: int, n: int) -> dt.date:
        first = dt.date(year, month, 1)
        offset = (6 - first.weekday()) % 7
        return first + dt.timedelta(days=offset + (n - 1) * 7)

    @classmethod
    def _dst_bounds_utc(cls, year: int) -> tuple[dt.datetime, dt.datetime]:
        # DST starts 2nd Sunday in March at 02:00 EST (07:00 UTC)
        # DST ends 1st Sunday in November at 02:00 EDT (06:00 UTC)
        start_date = cls._nth_sunday(year, 3, 2)
        end_date = cls._nth_sunday(year, 11, 1)
        start_utc = dt.datetime(
            start_date.year, start_date.month, start_date.day, 7, 0, tzinfo=dt.UTC
        )
        end_utc = dt.datetime(
            end_date.year, end_date.month, end_date.day, 6, 0, tzinfo=dt.UTC
        )
        return start_utc, end_utc

    def utcoffset(self, when: dt.datetime | None) -> dt.timedelta:
        if when is None:
            return self._EST
        if when.tzinfo is self or when.tzinfo is None:
            year = when.year
            spring_date = self._nth_sunday(year, 3, 2)
            fall_date = self._nth_sunday(year, 11, 1)
            naive = when.replace(tzinfo=None)
            spring_start = dt.datetime(
                spring_date.year, spring_date.month, spring_date.day, 2, 0
            )
            fall_ambiguous_start = dt.datetime(
                fall_date.year, fall_date.month, fall_date.day, 1, 0
            )
            fall_end = dt.datetime(fall_date.year, fall_date.month, fall_date.day, 2, 0)
            if spring_start <= naive < fall_ambiguous_start:
                return self._EDT
            if fall_ambiguous_start <= naive < fall_end:
                return self._EST if when.fold else self._EDT
            return self._EST
        utc_dt = when.astimezone(dt.UTC)
        start_utc, end_utc = self._dst_bounds_utc(utc_dt.year)
        return self._EDT if start_utc <= utc_dt < end_utc else self._EST

    def dst(self, when: dt.datetime | None) -> dt.timedelta:
        offset = self.utcoffset(when)
        return dt.timedelta(hours=1) if offset == self._EDT else dt.timedelta(0)

    def tzname(self, when: dt.datetime | None) -> str:
        return "EDT" if self.dst(when) else "EST"

    def fromutc(self, when: dt.datetime) -> dt.datetime:
        utc_dt = when.replace(tzinfo=dt.UTC)
        start_utc, end_utc = self._dst_bounds_utc(utc_dt.year)
        offset = self._EDT if start_utc <= utc_dt < end_utc else self._EST
        fold = 1 if end_utc <= utc_dt < end_utc + dt.timedelta(hours=1) else 0
        return (utc_dt + offset).replace(tzinfo=self, fold=fold)


def ny_timezone() -> dt.tzinfo:
    try:
        return ZoneInfo("America/New_York")
    except ZoneInfoNotFoundError:
        return _UsEasternTz()


NY_TZ = ny_timezone()


def to_ny(value: dt.datetime, tz: dt.tzinfo = NY_TZ) -> dt.datetime:
    if value.tzinfo is None:
        raise ValueError("Expected timezone-aware datetime")
    return value.astimezone(tz)


def ny_slot_utc(ny_now: dt.datetime, hour: int, minute: int) -> dt.datetime:
    local_slot = dt.datetime(
        ny_now.year,
        ny_now.month,
        ny_now.day,
        hour,
        minute,
        0,
        tzinfo=ny_now.tzinfo or NY_TZ,
    )
    return local_slot.astimezone(dt.UTC)


def parse_github_timestamp(value: object) -> dt.datetime | None:
    if not isinstance(value, str) or not value:
        return None
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = dt.datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(dt.UTC)


def emit(event: str, **fields: object) -> None:
    payload: dict[str, object] = {"event": event, **fields}
    print(json.dumps(payload, sort_keys=True), flush=True)


def is_preopen_run(run: dict[str, object]) -> bool:
    return (
        run.get("head_branch") == REF
        and run.get("event") == "workflow_dispatch"
        and run.get("display_title") != DIAGNOSTIC_TITLE
    )


def find_existing_run(
    runs: list[dict[str, object]],
    slot_utc: dt.datetime,
    attempt_started_at: dt.datetime | None = None,
) -> dict[str, object] | None:
    slot_floor = slot_utc - dt.timedelta(seconds=SLOT_LOOKBACK_SECONDS)
    attempt_floor = (
        attempt_started_at - dt.timedelta(seconds=ATTEMPT_LOOKBACK_SECONDS)
        if attempt_started_at is not None
        else None
    )
    for run in runs:
        if not isinstance(run, dict) or not is_preopen_run(run):
            continue
        created_at = parse_github_timestamp(run.get("created_at"))
        if created_at is None or created_at < slot_floor:
            continue
        status = run.get("status")
        conclusion = run.get("conclusion")
        if status in ACTIVE_STATUSES:
            return run
        if status == "completed" and conclusion == "success":
            return run
        if attempt_floor is not None and created_at >= attempt_floor:
            return run
    return None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class DispatchError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        retryable: bool = False,
        retry_after: int | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.retryable = retryable
        self.retry_after = retry_after


def parse_retry_after(header_value: str | None) -> int | None:
    if header_value is None:
        return None
    stripped = header_value.strip()
    if not stripped.isdigit():
        return None
    return min(int(stripped), MAX_RETRY_AFTER_SECONDS)


class GitHubDispatcher:
    def __init__(self, token: str, api_base: str = API_BASE) -> None:
        if not token or not token.strip():
            raise ValueError("GITHUB_TOKEN is required")
        self._token = token.strip()
        self._api_base = api_base.rstrip("/")
        self._opener = urllib.request.build_opener(NoRedirect)

    def _headers(self, *, json_body: bool = False) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "lab-bayn-premarket-dispatch",
        }
        if json_body:
            headers["Content-Type"] = "application/json"
        return headers

    def list_workflow_runs(self) -> list[dict[str, object]]:
        query = urllib.parse.urlencode(
            {"event": "workflow_dispatch", "branch": REF, "per_page": "20"}
        )
        request = urllib.request.Request(
            f"{self._api_base}/runs?{query}",
            headers=self._headers(),
            method="GET",
        )
        try:
            with self._opener.open(
                request, timeout=REQUEST_TIMEOUT_SECONDS
            ) as response:
                data = json.load(response)
        except urllib.error.HTTPError as error:
            code = error.code
            retry_after = parse_retry_after(error.headers.get("Retry-After"))
            error.close()
            raise DispatchError(
                f"GitHub run list returned HTTP {code}",
                status=code,
                retryable=code == 429 or 500 <= code < 600,
                retry_after=retry_after,
            ) from None
        except (
            urllib.error.URLError,
            TimeoutError,
            OSError,
            json.JSONDecodeError,
        ) as error:
            raise DispatchError(
                f"GitHub run list failed: {type(error).__name__}",
                retryable=True,
            ) from None
        runs = data.get("workflow_runs") if isinstance(data, dict) else None
        if not isinstance(runs, list):
            raise DispatchError(
                "GitHub run list returned invalid payload", retryable=True
            )
        return [run for run in runs if isinstance(run, dict)]

    def dispatch_preopen(self) -> None:
        body = json.dumps({"ref": REF, "inputs": {"mode": MODE}}).encode("utf-8")
        request = urllib.request.Request(
            f"{self._api_base}/dispatches",
            data=body,
            headers=self._headers(json_body=True),
            method="POST",
        )
        try:
            with self._opener.open(
                request, timeout=REQUEST_TIMEOUT_SECONDS
            ) as response:
                status = response.status
                response.read()
        except urllib.error.HTTPError as error:
            code = error.code
            retry_after = parse_retry_after(error.headers.get("Retry-After"))
            error.close()
            if code in PERMANENT_HTTP_STATUSES or (300 <= code < 400):
                raise DispatchError(
                    f"GitHub workflow dispatch returned HTTP {code}",
                    status=code,
                    retryable=False,
                ) from None
            raise DispatchError(
                f"GitHub workflow dispatch returned HTTP {code}",
                status=code,
                retryable=code == 429 or 500 <= code < 600,
                retry_after=retry_after,
            ) from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise DispatchError(
                f"GitHub workflow dispatch failed: {type(error).__name__}",
                retryable=True,
            ) from None
        if status != 204:
            raise DispatchError(
                f"GitHub workflow dispatch returned unexpected HTTP {status}",
                status=status,
                retryable=500 <= status < 600,
            )


def _sleep_within_cutoff(
    requested_seconds: float,
    now_fn: Callable[[], dt.datetime],
    sleep_fn: Callable[[float], None],
    cutoff_utc: dt.datetime,
) -> bool:
    remaining = (cutoff_utc - now_fn().astimezone(dt.UTC)).total_seconds()
    if remaining <= 0:
        return False
    sleep_fn(min(max(requested_seconds, 0.0), remaining))
    return now_fn().astimezone(dt.UTC) < cutoff_utc


def _confirm_run_id(
    client: GitHubDispatcher,
    slot_utc: dt.datetime,
    attempt_started_at: dt.datetime,
    sleep_fn: Callable[[float], None],
) -> int | None:
    for index in range(CONFIRM_ATTEMPTS):
        if index > 0:
            sleep_fn(CONFIRM_DELAY_SECONDS)
        try:
            runs = client.list_workflow_runs()
        except DispatchError:
            continue
        match = find_existing_run(runs, slot_utc, attempt_started_at)
        if match is not None and isinstance(match.get("id"), int):
            return match["id"]
    return None


def run_dispatch(
    client: GitHubDispatcher,
    *,
    now_fn: Callable[[], dt.datetime] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    tz: dt.tzinfo = NY_TZ,
) -> int:
    clock = now_fn or (lambda: dt.datetime.now(dt.UTC))
    ny_now = to_ny(clock(), tz)
    slot_utc = ny_slot_utc(ny_now, DISPATCH_HOUR, DISPATCH_MINUTE)
    slot_iso = slot_utc.isoformat().replace("+00:00", "Z")

    if ny_now.weekday() >= 5:
        emit("bayn_premarket_dispatch_rejected", reason="weekend", slot=slot_iso)
        return 1

    cutoff_utc = ny_slot_utc(ny_now, CUTOFF_HOUR, CUTOFF_MINUTE)
    early_floor_utc = slot_utc - dt.timedelta(seconds=EARLY_SKEW_SECONDS)
    now_utc = ny_now.astimezone(dt.UTC)

    if early_floor_utc <= now_utc < slot_utc:
        sleep_fn((slot_utc - now_utc).total_seconds())
        ny_now = to_ny(clock(), tz)
        now_utc = ny_now.astimezone(dt.UTC)

    if not (slot_utc <= now_utc < cutoff_utc):
        emit(
            "bayn_premarket_dispatch_rejected",
            reason="outside_preopen_window",
            slot=slot_iso,
            now=now_utc.isoformat().replace("+00:00", "Z"),
        )
        return 1

    attempt_started_at: dt.datetime | None = None
    last_error: DispatchError | None = None
    for attempt in range(1, MAX_DISPATCH_ATTEMPTS + 1):
        try:
            runs = client.list_workflow_runs()
            existing = find_existing_run(runs, slot_utc, attempt_started_at)
            if existing is not None:
                emit(
                    "bayn_premarket_dispatch_skipped",
                    reason="already_dispatched",
                    slot=slot_iso,
                    run_id=existing.get("id"),
                    status=existing.get("status"),
                    conclusion=existing.get("conclusion"),
                )
                return 0
            attempt_started_at = clock().astimezone(dt.UTC)
            if attempt_started_at >= cutoff_utc:
                emit(
                    "bayn_premarket_dispatch_failed",
                    reason="cutoff_reached",
                    slot=slot_iso,
                    now=attempt_started_at.isoformat().replace("+00:00", "Z"),
                    attempts=attempt,
                )
                return 1
            client.dispatch_preopen()
            run_id = _confirm_run_id(client, slot_utc, attempt_started_at, sleep_fn)
            emit(
                "bayn_premarket_dispatched",
                slot=slot_iso,
                run_id=run_id,
                accepted=True,
                attempts=attempt,
            )
            return 0
        except DispatchError as error:
            last_error = error
            if not error.retryable:
                emit(
                    "bayn_premarket_dispatch_failed",
                    reason="permanent_http_error",
                    status=error.status,
                    slot=slot_iso,
                    attempts=attempt,
                )
                return 1
            if attempt >= MAX_DISPATCH_ATTEMPTS:
                break
            backoff = RETRY_BACKOFF_SECONDS[
                min(attempt - 1, len(RETRY_BACKOFF_SECONDS) - 1)
            ]
            delay = (
                max(backoff, error.retry_after)
                if error.retry_after is not None
                else backoff
            )
            if not _sleep_within_cutoff(delay, clock, sleep_fn, cutoff_utc):
                emit(
                    "bayn_premarket_dispatch_failed",
                    reason="cutoff_reached",
                    status=error.status,
                    slot=slot_iso,
                    attempts=attempt,
                )
                return 1

    emit(
        "bayn_premarket_dispatch_failed",
        reason="retries_exhausted",
        status=last_error.status if last_error is not None else None,
        slot=slot_iso,
        attempts=MAX_DISPATCH_ATTEMPTS,
    )
    return 1


def main() -> int:
    token = os.environ.get("GITHUB_TOKEN", "")
    if not token.strip():
        emit("bayn_premarket_dispatch_failed", reason="missing_github_token")
        return 1
    client = GitHubDispatcher(token)
    return run_dispatch(client)


if __name__ == "__main__":
    sys.exit(main())
