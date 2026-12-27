"""The registered development-only stock universe for ALPHA-34."""

from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import BinaryIO

import numpy as np

DEV_START = "2016-01-04"
DEV_END = "2023-12-29"
SESSIONS = 2012
SECTOR_MANIFEST_SHA256 = "ffaa9d30d69d38307f69ec77f07c12cdd82c7407131a110bc3b88421b0f1676e"

# Stock classification from the SHA-256-pinned SIP manifest, including historical ticker MMC.
SECTORS = {
    "XLB": "LIN SHW FCX NEM APD ECL NUE",
    "XLC": "GOOGL META NFLX DIS CMCSA T VZ TMUS",
    "XLE": "XOM CVX COP EOG SLB MPC PSX VLO OXY",
    "XLF": "JPM BAC WFC GS MS C BLK SCHW AXP SPGI CB MMC PGR CME ICE USB PNC",
    "XLI": "GE CAT RTX HON UNP UPS BA LMT DE ETN ITW EMR GD NOC CSX WM",
    "XLK": (
        "AAPL MSFT NVDA AVGO AMD ORCL CRM ADBE CSCO ACN INTC TXN QCOM AMAT LRCX KLAC MU ADI INTU IBM NOW ANET SNPS CDNS"
    ),
    "XLP": "WMT PG COST KO PEP PM MO MDLZ CL TGT",
    "XLRE": "PLD AMT EQIX SPG PSA O",
    "XLU": "NEE SO DUK AEP SRE D EXC",
    "XLV": "LLY UNH JNJ ABBV MRK TMO ABT DHR PFE AMGN BMY GILD VRTX REGN ISRG BSX MDT SYK CI CVS",
    "XLY": "AMZN TSLA HD MCD NKE LOW SBUX TJX BKNG CMG ORLY MAR GM F",
}
STOCKS = tuple(sorted(symbol for members in SECTORS.values() for symbol in members.split()))
SYMBOLS = (*STOCKS, "SPY", "SHY")
SECTOR_COLUMNS = {
    sector: tuple(sorted(STOCKS.index(symbol) for symbol in members.split())) for sector, members in SECTORS.items()
}


def check_sessions(dates: np.ndarray) -> None:
    if dates.ndim != 1 or dates.dtype.kind != "U" or not len(dates):
        raise ValueError("expected ISO development session dates")
    if any(date.fromisoformat(day).isoformat() != day or not DEV_START <= day <= DEV_END for day in dates):
        raise ValueError(f"ALPHA-34 only admits development sessions {DEV_START} through {DEV_END}")
    if len(dates) != SESSIONS or dates[0] != DEV_START or dates[-1] != DEV_END or (dates[1:] <= dates[:-1]).any():
        raise ValueError("ALPHA-34 needs the full ordered 2,012-session development calendar")


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    marks: np.ndarray  # (session, symbol, open/close)
    baseline: np.ndarray  # (session, B0/Macro V3), already net at 5 bp

    def opening_replay_bars(self) -> np.ndarray:
        # OpeningReplay only consumes columns 0 and 3. Preserve every missing quote.
        opens, closes = self.marks.transpose(2, 0, 1)
        return np.stack((opens, np.maximum(opens, closes), np.minimum(opens, closes), closes), axis=-1)


def load_panel(path: Path | BinaryIO) -> Panel:
    with np.load(path, allow_pickle=False) as archive:
        if set(archive.files) != {"dates", "symbols", "marks", "baseline"} or len(archive.files) != 4:
            raise ValueError("unexpected ALPHA-34 payload members")
        dates = archive["dates"]
        check_sessions(dates)
        symbols = archive["symbols"]
        if symbols.dtype.kind != "U" or tuple(symbols.tolist()) != SYMBOLS:
            raise ValueError("ALPHA-34 only admits the registered 138 stocks, SPY and SHY in order")
        marks, baseline = archive["marks"], archive["baseline"]
    if marks.shape != (SESSIONS, len(SYMBOLS), 2) or marks.dtype != np.float64:
        raise ValueError("invalid ALPHA-34 open/close matrix")
    seen = np.isfinite(marks)
    if (
        np.isinf(marks).any()
        or not np.array_equal(seen[..., 0], seen[..., 1])
        or not seen[:, -2:].all()
        or not seen[:, :-2].any(axis=0).all()
        or (marks[seen] <= 0).any()
    ):
        raise ValueError("invalid or missing marks in the ALPHA-34 universe")
    if baseline.shape != (SESSIONS, 2) or not np.isfinite(baseline).all() or (baseline <= -1).any():
        raise ValueError("invalid aligned B0 and Macro V3 returns")
    return Panel(dates, marks, baseline)
