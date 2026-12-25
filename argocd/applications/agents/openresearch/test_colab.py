import asyncio
import importlib.util
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location(
    "orx_colab", Path(__file__).with_name("orx_colab.py")
)
colab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(colab)


def test_select_only_eligible_gpu_specs():
    gpu = {"variant": "VARIANT_GPU", "accelerator": "L4", "shape": "standard"}
    specs = [
        {"key": gpu, "eligible": True},
        {"key": gpu, "eligible": False},
        {"key": {"variant": "VARIANT_CPU"}, "eligible": True},
    ]
    assert colab.gpu_specs({"runtimeSpecs": specs}) == [gpu]


@pytest.mark.parametrize("failure", [None, "create_runtime", "execute_code"])
def test_release_own_gpu_even_after_missing_reply(failure):
    other = "runtimes/run-abcdef012345-other"
    active = [other]
    calls = []

    async def call(tool, args):
        calls.append(tool)
        if tool == "list_runtimes":
            return {"runtimes": [{"name": name} for name in active]}
        if tool == "create_runtime":
            active.append("runtimes/run-abcdef012345-" + args["runtimeId"])
        if tool == failure:
            raise TimeoutError
        if tool == "create_runtime":
            return {"name": active[-1]}
        if tool == "create_session":
            return {"name": args["parent"] + "/sessions/orx"}
        if tool == "execute_code":
            return {"stdout": "ok"}
        assert tool == "delete_runtime"
        active.remove(args["name"])
        return {}

    def launch():
        asyncio.run(colab.run_cell(call, {"accelerator": "L4"}, "print('ok')"))

    if failure:
        with pytest.raises(TimeoutError):
            launch()
    else:
        launch()
    assert calls[0] == calls[-1] == "list_runtimes"
    assert calls.count("create_runtime") == calls.count("delete_runtime") == 1
    assert active == [other]
