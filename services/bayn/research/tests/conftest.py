from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from bayn_research.playground.colab_runner import Payload
    from bayn_research.playground.dev_pack import DevPack


@pytest.fixture(scope="session")
def synthetic_pack(tmp_path_factory: pytest.TempPathFactory) -> DevPack:
    from bayn_research.playground.dev_pack import build_pack

    return build_pack(tmp_path_factory.mktemp("synthetic-pack"), synthetic=True)


@pytest.fixture(scope="session")
def synthetic_payload(synthetic_pack: DevPack) -> Payload:
    from bayn_research.playground.colab_runner import payload_for

    return payload_for(synthetic_pack)
