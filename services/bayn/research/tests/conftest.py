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


@pytest.fixture(autouse=True)
def _pin_single_torch_thread() -> Iterator[None]:
    """Prevent multi-core OpenMP/ATen spinlock contention on small CPU tensor tests."""
    if (torch := sys.modules.get("torch")) is not None and torch.get_num_threads() != 1:
        torch.set_num_threads(1)
    yield
    if (torch := sys.modules.get("torch")) is not None and torch.get_num_threads() != 1:
        torch.set_num_threads(1)


@pytest.fixture(scope="session")
def synthetic_pack(tmp_path_factory: pytest.TempPathFactory) -> DevPack:
    from bayn_research.playground.dev_pack import build_pack

    return build_pack(tmp_path_factory.mktemp("synthetic-pack"), synthetic=True)


@pytest.fixture(scope="session")
def synthetic_payload(synthetic_pack: DevPack) -> Payload:
    from bayn_research.playground.colab_runner import payload_for

    return payload_for(synthetic_pack)
