"""Preregistered ALPHA-32 roster, order clocks and development protocol."""

from dataclasses import dataclass
from datetime import date

import numpy as np

EXPERIMENT = "ALPHA-32"
HYPOTHESIS = (
    "Closing pressure, opening exhaustion and volume-clock liquidity provision in the exact-62 SIP equity roster "
    "can add net log-growth to B0 and Macro V3 without concentration in a single name."
)
FIRST, LAST, SESSIONS, SLOTS = "2016-01-04", "2023-12-29", 2012, 78
ETFS = frozenset(
    ["ARKK", "GLD", "IEF", "IWM", "QQQ", "SMH", "SPY", "TLT", "USO", "XBI", "XLE", "XLF", "XLI", "XLK", "XLV", "XLY"]
)
STOCKS = tuple(
    [
        "AAPL",
        "ALAB",
        "AMAT",
        "AMD",
        "AMZN",
        "ANET",
        "APP",
        "ARM",
        "ASML",
        "AVGO",
        "CEG",
        "COHR",
        "COIN",
        "CRDO",
        "CRWD",
        "GEV",
        "GOOGL",
        "HOOD",
        "INTC",
        "KLAC",
        "LITE",
        "LRCX",
        "META",
        "MRVL",
        "MSFT",
        "MSTR",
        "MU",
        "NET",
        "NFLX",
        "NOW",
        "NVDA",
        "ORCL",
        "PANW",
        "PLTR",
        "SHOP",
        "SMCI",
        "SNDK",
        "SNOW",
        "SOFI",
        "SPOT",
        "TSLA",
        "TSM",
        "UBER",
        "VRT",
        "VST",
        "WDC",
    ]
)
FEES = (0, 2, 5, 10, 15)
GROSS = 0.8
VARIANCE_CAP = 0.12
BORROW = 0.005
HISTORY, RISK_WINDOW, REFIT, TRAIN = 60, 20, 21, 252
MIN_HOLD, MAX_HOLD, DEAD_BAND = 3, 5, 0.30
PURGE, EMBARGO = 20, 5
ATOL, RTOL = 3e-6, 3e-4


@dataclass(frozen=True)
class Trial:
    signal: str
    clock: str


TRIALS = {
    "ALPHA-32A-NEXT-OPEN": Trial("close", "next-open"),
    "ALPHA-32A-OVERNIGHT": Trial("early_close", "overnight"),
    "ALPHA-32B-OPENING": Trial("opening", "intraday"),
    "ALPHA-32B-HYSTERESIS": Trial("hysteresis", "carry"),
    "ALPHA-32C-ERC": Trial("erc", "carry"),
    "ALPHA-32C-SHRINK": Trial("shrink", "carry"),
}


def check_dev_dates(dates: np.ndarray, *, full: bool = False) -> None:
    if (
        dates.ndim != 1
        or dates.dtype.kind != "U"
        or not len(dates)
        or any(date.fromisoformat(d).isoformat() != d or not FIRST <= d <= LAST for d in dates)
        or np.any(dates[:-1] >= dates[1:])
        or (full and (len(dates), dates[0], dates[-1]) != (SESSIONS, FIRST, LAST))
    ):
        raise ValueError("ALPHA-32 requires strictly ordered development dates ending no later than 2023-12-29")
