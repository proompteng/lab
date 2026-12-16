from __future__ import annotations

import sys
from collections.abc import Iterator
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from bayn_research.playground.colab_runner import Payload
    from bayn_research.playground.dev_pack import DevPack


@pytest.fixture(scope="session", autouse=True)
def _restore_torch_threads_after_session() -> Iterator[None]:
    initial_threads: int | None = None
    if (torch := sys.modules.get("torch")) is not None:
        initial_threads = torch.get_num_threads()
    try:
        yield
    finally:
        if initial_threads is not None and (torch := sys.modules.get("torch")) is not None:
            torch.set_num_threads(initial_threads)


@pytest.fixture(scope="module", autouse=True)
def _default_single_torch_thread() -> Iterator[None]:
    """Default each test module to one CPU thread so small tensor tests avoid OpenMP contention."""
    if (torch := sys.modules.get("torch")) is not None and torch.get_num_threads() != 1:
        torch.set_num_threads(1)
    yield
    if (torch := sys.modules.get("torch")) is not None and torch.get_num_threads() != 1:
        torch.set_num_threads(1)


@pytest.fixture(autouse=True)
def _restore_torch_threads_after_test() -> Iterator[None]:
    """Prevent per-test torch.set_num_threads calls from leaking into subsequent tests."""
    torch = sys.modules.get("torch")
    before = torch.get_num_threads() if torch is not None else None
    yield
    if (torch := sys.modules.get("torch")) is not None:
        target = 1 if before is None else before
        if torch.get_num_threads() != target:
            torch.set_num_threads(target)


@pytest.fixture(scope="session")
def synthetic_pack(tmp_path_factory: pytest.TempPathFactory) -> DevPack:
    from bayn_research.playground.dev_pack import build_pack

    return build_pack(tmp_path_factory.mktemp("synthetic-pack"), synthetic=True)


@pytest.fixture(scope="session")
def synthetic_payload(synthetic_pack: DevPack) -> Payload:
    from bayn_research.playground.colab_runner import payload_for

    return payload_for(synthetic_pack)


@pytest.fixture
def frozen_policy_weights():
    import numpy as np

    from bayn_research.experiments.alpha49_protocol import EXPERTS
    from bayn_research.models.alpha42_features import RESIDUAL_NAMES, RISK_NAMES, SEEDS, TUG_NAMES, WIDTH

    policies = len(EXPERTS) * len(SEEDS)
    features = len(RISK_NAMES) + len(TUG_NAMES) + len(RESIDUAL_NAMES)
    tensors = {
        "embed": np.zeros((policies, features, WIDTH), dtype=np.float32),
        "attention": np.zeros((policies, WIDTH, 1), dtype=np.float32),
        "gate": np.zeros((policies, WIDTH, WIDTH), dtype=np.float32),
        "residual": np.zeros((policies, WIDTH, WIDTH), dtype=np.float32),
        "score": np.zeros((policies, WIDTH, 1), dtype=np.float32),
        "log_tau": np.zeros(policies, dtype=np.float32),
    }
    tensors["embed"][:, 0, 0] = np.arange(1, policies + 1) / policies
    tensors["score"][:, 0, 0] = 2
    return tensors
