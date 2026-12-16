"""Pair the selected trial with its zero-fee returns and traded NAV in one operation."""

from collections.abc import Sequence

import numpy as np
from numpy.typing import ArrayLike

from bayn_research.validation.portfolio import PortfolioPath


def discovery_paths(returns: ArrayLike, turnover: ArrayLike, selected: int) -> dict[str, list]:
    gross, traded = np.asarray(returns), np.asarray(turnover)
    if (
        gross.ndim != 2
        or gross.shape != traded.shape
        or not gross.shape[1]
        or not 0 <= selected < len(gross)
        or not np.isfinite(gross).all()
        or not np.isfinite(traded).all()
        or (traded < 0).any()
    ):
        raise ValueError("Expected aligned finite returns and nonnegative turnover for every trial and session")
    family, amounts = gross.tolist(), traded.tolist()
    return {
        "candidateReturns": family[selected],
        "candidateDailyTurnover": amounts[selected],
        "familyReturnMatrix": family,
        "familyDailyTurnoverMatrix": amounts,
    }


def opening_paths(paths: Sequence[PortfolioPath], fees: Sequence[int], selected: int) -> dict[str, list]:
    zero = fees.index(0)
    return discovery_paths([p.returns[zero] for p in paths], [p.turnover[zero] for p in paths], selected)
