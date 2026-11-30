"""Point-in-time quarterly accounting signals from accession-dated SEC Company Facts."""

from __future__ import annotations

import datetime as dt
import gzip
import json
import math
import re
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import InitVar, astuple, dataclass
from functools import cache
from itertools import pairwise
from pathlib import Path

import numpy as np
from scipy.stats import rankdata

# Canonical GAAP tags only. Filing-wide custom concepts and mixed currencies are not proxies for missing data.
EXTRA_TAGS = {
    "operating": ("OperatingIncomeLoss",),
    "interest": ("InterestExpense", "InterestAndDebtExpense", "InterestExpenseDebt"),
    "pretax": ("IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",),
    "tax": ("IncomeTaxExpenseBenefit",),
    "liabilities": ("Liabilities",),
    "equity": ("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", "StockholdersEquity"),
    "cash_balance": ("CashAndCashEquivalentsAtCarryingValue",),
    "debt_long": ("LongTermDebtNoncurrent", "LongTermDebtAndCapitalLeaseObligationsNoncurrent"),
    "debt_current": ("LongTermDebtCurrent", "LongTermDebtAndCapitalLeaseObligationsCurrent"),
    "current_assets": ("AssetsCurrent",),
    "current_liabilities": ("LiabilitiesCurrent",),
    "ppe": ("PropertyPlantAndEquipmentNet",),
    "capex": ("PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"),
    "issuance": ("ProceedsFromIssuanceOfCommonStock", "ProceedsFromSaleOfTreasuryStock"),
    "repurchases": ("PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity"),
}
BALANCES = {
    "assets",
    "liabilities",
    "equity",
    "cash_balance",
    "debt_long",
    "debt_current",
    "current_assets",
    "current_liabilities",
    "ppe",
}
QUALITY = (
    "gross_profitability",
    "cash_based_operating_profitability",
    "operating_profitability",
    "roic",
    "gross_margin",
    "gross_margin_stability",
    "low_leverage",
    "interest_coverage",
    "piotroski",
)
INVESTMENT = (
    "low_operating_accruals",
    "low_percent_operating_accruals",
    "low_asset_growth",
    "low_ppe_growth",
    "low_capex_growth",
    "net_buyback_yield_on_equity",
)
MOMENTUM = ("sue", "surge", "cash_flow_surprise", "operating_margin_acceleration")
FACTORS = QUALITY + INVESTMENT + MOMENTUM
STALE_DAYS = 183
CAP = 0.05
ALLOCATION = 0.25
MISSING = math.nan
CIK = re.compile(r"[0-9]{10}")
ACCESSION = re.compile(r"[0-9]{10}-[0-9]{2}-[0-9]{6}")


@cache
def _tags():
    from bayn_research.models.sec_nlp_lazy_prices import FACT_TAGS

    return {**FACT_TAGS, **EXTRA_TAGS}


@cache
def _cutoff() -> dt.date:
    from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF

    return iso(CANONICAL_DEV_CUTOFF)


def iso(value: str) -> dt.date:
    parsed = dt.date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError(f"Expected YYYY-MM-DD, got {value!r}")
    return parsed


@dataclass(frozen=True)
class XbrlFact:
    concept: str
    start: dt.date | None
    end: dt.date
    filed: dt.date
    accession: str
    priority: int
    value: float
    through: InitVar[dt.date | None] = None

    def __post_init__(self, through: dt.date | None) -> None:
        tags = _tags()
        if (
            self.concept not in tags
            or (self.start is None) != (self.concept in BALANCES)
            or (self.start is not None and self.start >= self.end)
            or not self.end <= self.filed <= (through if through is not None else _cutoff())
            or not ACCESSION.fullmatch(self.accession)
            or not 0 <= self.priority < len(tags[self.concept])
            or not math.isfinite(self.value)
        ):
            raise ValueError(f"Invalid SEC vintage {self.concept}/{self.accession}")


def parse_company_facts(payload: Mapping, cik: str) -> tuple[XbrlFact, ...]:
    return parse_admitted_company_facts(payload, cik, through=_cutoff())


def parse_admitted_company_facts(payload: Mapping, cik: str, *, through: dt.date) -> tuple[XbrlFact, ...]:
    """Filter on the SEC's filed date before accessing any economic field."""
    from bayn_research.models.sec_nlp_lazy_prices import FACT_FORMS, SEC_HISTORY_START

    if not CIK.fullmatch(cik) or str(payload["cik"]).zfill(10) != cik:
        raise ValueError(f"Company Facts CIK mismatch: {cik}")
    gaap = payload["facts"].get("us-gaap", {})
    facts = set()
    cutoff = through.isoformat()
    for concept, aliases in _tags().items():
        for priority, tag in enumerate(aliases):
            for row in gaap.get(tag, {}).get("units", {}).get("USD", ()):
                filed = row["filed"]
                if not SEC_HISTORY_START <= filed <= cutoff or row.get("form") not in FACT_FORMS:
                    continue
                start, end = row.get("start"), row["end"]
                if end > filed or (start is None) != (concept in BALANCES) or (start is not None and start >= end):
                    continue
                facts.add(
                    XbrlFact(
                        concept,
                        iso(start) if start else None,
                        iso(end),
                        iso(filed),
                        row["accn"],
                        priority,
                        float(row["val"]),
                        through=through,
                    )
                )
    return tuple(
        sorted(facts, key=lambda f: (f.filed, f.concept, f.end, f.start or f.end, f.priority, f.accession, f.value))
    )


def fetch_company_facts(symbols: Sequence[str], out: Path) -> None:
    """Galactic only. Never persist the unfiltered API response."""
    from bayn_research.models.sec_nlp_lazy_prices import SecClient, resolve_ciks

    client = SecClient()
    ciks = resolve_ciks(client, symbols)
    out.mkdir(mode=0o700, parents=True, exist_ok=True)

    def fetch(symbol: str) -> None:
        path = out / f"{symbol}.json.gz"
        if path.exists():
            if tuple(load_company_facts(path)) != ciks[symbol]:
                raise ValueError(f"{symbol}: cached CIKs differ from the SEC mapping")
            return
        entities = {}
        for cik in ciks[symbol]:
            url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
            entities[cik] = [astuple(f) for f in parse_company_facts(client.json(url), cik)]
        if not any(entities.values()):
            raise ValueError(f"{symbol}: no admitted USD XBRL vintages")
        temporary = path.with_suffix(".partial")
        raw = json.dumps(entities, separators=(",", ":"), default=dt.date.isoformat, allow_nan=False).encode()
        temporary.write_bytes(gzip.compress(raw, mtime=0))
        temporary.replace(path)

    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(fetch, symbols))


def load_company_facts(path: Path) -> dict[str, tuple[XbrlFact, ...]]:
    entities = json.loads(gzip.decompress(path.read_bytes()))
    if not entities or any(not CIK.fullmatch(cik) for cik in entities):
        raise ValueError(f"{path.name}: expected verified issuer CIKs")
    return {
        cik: tuple(XbrlFact(k, iso(s) if s else None, iso(e), iso(f), a, p, v) for k, s, e, f, a, p, v in rows)
        for cik, rows in entities.items()
    }


# State keys are concept, period end, period start. Retain the alias so YTD differencing
# cannot subtract values with different definitions (e.g. continuing operations vs total).
Vintage = tuple[int, float]
Book = dict[str, dict[dt.date, dict[dt.date | None, Vintage]]]


def _quarter(series: dict[dt.date, dict[dt.date | None, Vintage]], end: dt.date, previous: dt.date | None) -> float:
    values = series.get(end, {})
    direct = {
        start: value for start, (_, value) in values.items() if start is not None and 60 <= (end - start).days <= 120
    }
    if previous is not None:
        day_after = previous + dt.timedelta(days=1)
        if day_after in direct:
            return direct[day_after]
    if len(direct) == 1:
        return next(iter(direct.values()))
    if direct or previous is None:
        return MISSING
    prior = series.get(previous, {})
    inferred = [
        value - prior[start][1]
        for start, (tag, value) in values.items()
        if start in prior and prior[start][0] == tag and start is not None and 140 <= (end - start).days <= 400
    ]
    return inferred[0] if len(inferred) == 1 else MISSING


def _ratio(x: float, y: float) -> float:
    return x / y if y > 0 else MISSING


def _year_ago(ends: list[dt.date], end: dt.date) -> dt.date | None:
    prior = (date for date in ends if 330 <= (end - date).days <= 400)
    return min(prior, key=lambda date: (abs((end - date).days - 365), date), default=None)


def _snapshot(book: Book, end: dt.date) -> tuple[float, ...]:
    # 16 quarters cover the current/prior TTM and eight earlier seasonal surprises.
    ends = sorted(book["assets"])[-16:]
    years = {day: _year_ago(ends, day) for day in ends}
    prev = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}

    def balance(key, day=end):
        return book[key].get(day, {}).get(None, (0, MISSING))[1]

    def quarter(key, day=end):
        return _quarter(book[key], day, prev.get(day)) if day is not None else MISSING

    def trailing(key, day=end):
        values = []
        for _ in range(4):
            values.append(quarter(key, day))
            day = prev.get(day)
        return sum(values)

    def gross(day):
        value = quarter("gross", day)
        return value if math.isfinite(value) else quarter("revenue", day) - quarter("cost", day)

    def ttm_gross(day):
        values = []
        for _ in range(4):
            values.append(gross(day))
            day = prev.get(day)
        return sum(values)

    def margin(day):
        return _ratio(ttm_gross(day), trailing("revenue", day))

    def capital(day):
        return (
            balance("equity", day)
            + balance("debt_long", day)
            + balance("debt_current", day)
            - balance("cash_balance", day)
        )

    def growth(key, current, before):
        return _ratio(current(key), current(key, before)) - 1

    def surprise(key):
        seasonals = {day: quarter(key, day) - quarter(key, years[day]) for day in ends}
        history = [seasonals[day] for day in ends if day < end and math.isfinite(seasonals[day])][-8:]
        scale = float(np.std(history, ddof=1)) if len(history) >= 4 else MISSING
        return _ratio(seasonals[end], scale)

    year = years[end]
    assets = balance("assets")
    avg_assets = (assets + balance("assets", year)) / 2
    operating, income, cash = trailing("operating"), trailing("income"), trailing("cash")
    revenue = trailing("revenue")
    accrual = income - cash
    profit = _ratio(ttm_gross(end), assets)
    tax = _ratio(trailing("tax"), trailing("pretax"))
    roic = _ratio(operating * (1 - tax), (capital(end) + capital(year)) / 2) if 0 <= tax <= 1 else MISSING
    gross_margin = margin(end)
    gross_q = []
    day = end
    for _ in range(4):
        gross_q.append(_ratio(gross(day), quarter("revenue", day)))
        day = prev.get(day)
    stability = -float(np.std(gross_q)) if np.isfinite(gross_q).all() else MISSING
    buybacks = trailing("repurchases") - trailing("issuance")

    checks = (
        _ratio(income, assets),
        _ratio(cash, assets),
        _ratio(income, assets) - _ratio(trailing("income", year), balance("assets", year)),
        -accrual,
        _ratio(balance("debt_long", year), balance("assets", year)) - _ratio(balance("debt_long"), assets),
        _ratio(balance("current_assets"), balance("current_liabilities"))
        - _ratio(balance("current_assets", year), balance("current_liabilities", year)),
        buybacks,
        gross_margin - margin(year),
        _ratio(revenue, assets) - _ratio(trailing("revenue", year), balance("assets", year)),
    )
    observed = [check for check in checks if math.isfinite(check)]
    piotroski = sum(check > 0 for check in observed) / len(observed) if len(observed) >= 6 else MISSING
    prior, two_ago = prev.get(end), prev.get(prev.get(end))

    def operating_margin(day):
        return _ratio(quarter("operating", day), quarter("revenue", day))

    return (
        profit,
        _ratio(operating - accrual, avg_assets),
        _ratio(operating, assets),
        roic,
        gross_margin,
        stability,
        -_ratio(balance("liabilities"), assets),
        _ratio(operating, trailing("interest")),
        piotroski,
        -_ratio(accrual, avg_assets),
        -_ratio(accrual, abs(income)),
        -growth("assets", balance, year),
        -growth("ppe", balance, year),
        -growth("capex", trailing, year),
        _ratio(buybacks, balance("equity")),
        surprise("income"),
        surprise("revenue"),
        surprise("cash"),
        operating_margin(end) - 2 * operating_margin(prior) + operating_margin(two_ago),
    )


def align_factors(dates: Sequence[str], entities: Mapping[str, Sequence[XbrlFact]]) -> np.ndarray:
    return align_snapshots(dates, entities, len(FACTORS), _snapshot, first_reported=False)


def _alpha37_snapshot(book: Book, end: dt.date) -> tuple[float, ...]:
    ends = sorted(book["assets"])[-16:]
    previous = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}

    def quarter(key, day):
        return _quarter(book[key], day, previous.get(day)) if day is not None else MISSING

    def assets(day):
        return book["assets"].get(day, {}).get(None, (0, MISSING))[1]

    roa = {day: _ratio(quarter("income", day), assets(day)) for day in ends}
    seasonal = {day: value - roa.get(_year_ago(ends, day), MISSING) for day, value in roa.items()}
    history = [seasonal[day] for day in ends if day < end and math.isfinite(seasonal[day])][-8:]
    surprise = _ratio(seasonal[end], float(np.std(history, ddof=1))) if len(history) >= 4 else MISSING
    growth = roa[end] - roa.get(previous.get(end), MISSING)
    gross, accrual, day = 0.0, 0.0, end
    for _ in range(4):
        direct = quarter("gross", day)
        gross += direct if math.isfinite(direct) else quarter("revenue", day) - quarter("cost", day)
        accrual += quarter("income", day) - quarter("cash", day)
        day = previous.get(day)
    return (
        surprise,
        growth,
        _ratio(gross, assets(end)),
        _ratio(accrual, (assets(end) + assets(_year_ago(ends, end))) / 2),
    )


def align_alpha37_quality(dates: Sequence[str], entities: Mapping[str, Sequence[XbrlFact]]) -> np.ndarray:
    return align_snapshots(dates, entities, 4, _alpha37_snapshot, first_reported=False)


def align_snapshots(
    dates: Sequence[str],
    entities: Mapping[str, Sequence[XbrlFact]],
    width: int,
    evaluate: Callable[[Book, dt.date], tuple[float, ...]],
    *,
    first_reported: bool,
) -> np.ndarray:
    """A Filed date plus one *complete* following session must elapse before a vintage is usable."""
    sessions = np.array([iso(day) for day in dates], dtype="datetime64[D]")
    if not len(sessions) or (np.diff(sessions).astype(int) <= 0).any() or sessions[-1] > np.datetime64(_cutoff()):
        raise ValueError("Expected an ordered development-only session calendar")
    return align_admitted_filing_events(sessions, entities, width, evaluate, first_reported=first_reported)


def align_admitted_filing_events(
    sessions: np.ndarray,
    entities: Mapping[str, Sequence[XbrlFact]],
    width: int,
    evaluate: Callable[[Book, dt.date], tuple[float, ...]],
    *,
    first_reported: bool,
) -> np.ndarray:
    """Align events after the calling study has admitted its session calendar."""
    books: dict[str, Book] = {cik: {tag: defaultdict(dict) for tag in _tags()} for cik in entities}
    events = defaultdict(lambda: defaultdict(list))
    for cik, facts in entities.items():
        for fact in facts:
            events[fact.filed][(cik, fact.concept, fact.end, fact.start)].append(fact)
    result = np.full((len(sessions), width), MISSING)
    previous_row = 0
    snapshot = None

    def carry(until: int) -> None:
        if snapshot is not None:
            period, factors = snapshot
            expires = sessions.searchsorted(np.datetime64(period + dt.timedelta(days=STALE_DAYS)), side="right")
            result[previous_row : min(until, expires)] = factors

    for filed, batch in sorted(events.items()):
        active = int(sessions.searchsorted(np.datetime64(filed), side="right")) + 1
        if active >= len(sessions):
            break
        if active > previous_row:
            carry(active)
        for (cik, concept, end, start), group in batch.items():
            period = books[cik][concept][end]
            if first_reported and start in period:
                continue
            first = min(f.priority for f in group)
            values = {f.value for f in group if f.priority == first}
            period[start] = first, next(iter(values)) if len(values) == 1 else MISSING
        # Keep legal entities separate. Use the newest balance period, breaking ties with the mapped CIK.
        # Events on a weekend can all activate on one session; only its last snapshot is visible.
        candidates = [
            (end, -i, book)
            for i, book in enumerate(books.values())
            if (end := max(book["assets"], default=None)) is not None
        ]
        snapshot = None
        if candidates:
            end, _, book = max(candidates, key=lambda item: item[:2])
            if book["assets"][end][None][1] > 0:
                snapshot = (end, evaluate(book, end))
        previous_row = active
    carry(len(sessions))
    return result


def sector_ranks(factors: np.ndarray, sector: np.ndarray, *, minimum: int = 3) -> np.ndarray:
    """Center average-tie percentile ranks by sector/date. Missing facts are never assigned a rank."""
    if factors.ndim != 3 or sector.shape != (factors.shape[1],) or minimum < 2:
        raise ValueError("Expected (sessions, stocks, factors) and one sector per stock")
    result = np.full_like(factors, np.nan)
    for group in np.unique(sector):
        names = sector == group
        values = factors[:, names, :]
        n = np.isfinite(values).sum(axis=1, keepdims=True)
        rank = rankdata(values, axis=1, nan_policy="omit")
        result[:, names, :] = np.divide(2 * rank - n - 1, n - 1, out=np.full_like(values, np.nan), where=n >= minimum)
    return result


def portfolio_weights(scores, inverse_vol, membership):
    """Dollar/sector neutralize, inverse-vol size and scale the book to its gross/name limits."""
    valid = scores.isfinite() & (inverse_vol > 0)
    center = (scores.where(valid, 0) @ membership) / (valid.to(scores.dtype) @ membership).clamp_min(1)
    raw = (scores - center @ membership.T).where(valid, 0).mul(2).tanh() * inverse_vol
    long, short = raw.clamp_min(0), (-raw).clamp_min(0)
    positive, negative = long @ membership, short @ membership
    matched = positive.minimum(negative)
    w = long * ((matched / positive.clamp_min(1e-15)) @ membership.T)
    w -= short * ((matched / negative.clamp_min(1e-15)) @ membership.T)
    gross_scale = w.abs().sum(-1, keepdim=True).clamp_min(1e-15).reciprocal()
    cap_scale = CAP / w.abs().amax(-1, keepdim=True).clamp_min(1e-15)
    return w * gross_scale.minimum(cap_scale)


def blend(candidate, baseline):
    """Fixed 25% candidate allocation funded by the 50/50 incumbent."""
    return (1 - ALLOCATION) * baseline + ALLOCATION * candidate


def net_log_growth_lift(weight, asset_returns, incumbent, continuity, borrow_days, *, fee, borrow_rate):
    """Differentiable period log lift after drifted-weight fees and calendar-day short borrow."""
    import torch

    gross = (weight * asset_returns).sum(-1)
    drifted = weight[:, :-1] * (1 + asset_returns[:, :-1]) / (1 + gross[:, :-1, None]).clamp_min(1e-8)
    incoming = torch.cat((torch.zeros_like(weight[:, :1]), drifted * continuity[..., None]), dim=1)
    traded = (weight - incoming).abs().sum(-1) * fee
    borrow = (-weight).clamp_min(0).sum(-1) * (borrow_rate / 365) * borrow_days
    # Do not clip losses out of the log domain. The caller rejects diverged fits.
    return torch.log1p(blend(gross - traded - borrow, incumbent)) - torch.log1p(incumbent)
