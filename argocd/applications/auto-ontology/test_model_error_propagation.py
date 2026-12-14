"""Unit tests for model-error-propagation.patch against Auto Ontology v1.3.0 pipeline."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

APP_DIR = Path(__file__).resolve().parent
PATCH_PATH = APP_DIR / "model-error-propagation.patch"
KUSTOMIZATION_PATH = APP_DIR / "kustomization.yaml"
DEPLOYMENT_PATCH_PATH = APP_DIR / "sql-routing-deployment.patch.yaml"


def _build_v130_pipeline_fixture() -> str:
    """Exact upstream NVIDIA Auto Ontology v1.3.0 auto_ontology/retrieval/text_to_sql/pipeline.py."""
    return '''# SPDX-FileCopyrightText: Copyright (c) 2026, NVIDIA CORPORATION & AFFILIATES.
# All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""The text-to-SQL pipeline: the ReAct agent, then the answer or the refusal.

The agent decides everything about the query itself; the pipeline only carries
its result to the node that formats the reply, and reports each step.
"""

import logging
from typing import Any, Callable, Dict, Iterator, Literal

from auto_ontology.retrieval.text_to_sql.state import (
    TextToSQLPayload,
    AgentState,
    get_question_for_processing,
)
from auto_ontology.retrieval.text_to_sql.agents.response import ResponseAgent
from auto_ontology.retrieval.text_to_sql.agents.sql_unconstructable import (
    SQLUnconstructableAgent,
)
from auto_ontology.retrieval.text_to_sql.base import agent_wrapper
from auto_ontology.retrieval.text_to_sql.react.agent import (
    STEP_NAME as REACT_STEP,
    ReactSQLAgent,
)

logger = logging.getLogger(__name__)

Step = Callable[[AgentState], Dict[str, Any]]
StepEvent = tuple[Literal["start", "end"], str, Dict[str, Any] | None]


def route_react(state: AgentState) -> str | None:
    """A query is formatted, and a prediction or an information answer is
    already the answer; anything else is reported as unanswerable."""
    if state.get("decision") == "valid_sql":
        return "format_and_respond"
    if state.get("decision") in ("predicted", "information_answer"):
        return None
    return "unconstructable_sql_response"


def log_step_visit(state, step_name: str):
    """
    Track how many times each step was visited during a run.
    """
    path_state = state.get("path_state", {})
    counts = path_state.get("node_visit_counts", {})
    counts[step_name] = counts.get(step_name, 0) + 1
    path_state["node_visit_counts"] = counts
    state["path_state"] = path_state
    total = sum(counts.values())
    logger.info(f"🔁 Node visits: {counts} | Total visits this run: {total}")


def create_steps() -> dict[str, Step]:
    return {
        REACT_STEP: agent_wrapper(ReactSQLAgent()),
        "format_and_respond": agent_wrapper(ResponseAgent()),
        "unconstructable_sql_response": agent_wrapper(SQLUnconstructableAgent()),
    }


def run_steps(state: AgentState, steps: dict[str, Step]) -> Iterator[StepEvent]:
    """Run the agent and then the step that reports its outcome.

    Yields ``("start", step, None)`` before a step runs, so a client can label
    the work in progress, and ``("end", step, output)`` once it returns. Each
    output overwrites the matching top-level keys of ``state``, which is
    updated in place.
    """
    step_name: str | None = REACT_STEP
    while step_name:
        yield "start", step_name, None
        log_step_visit(state, step_name)
        output = steps[step_name](state) or {}
        state.update(output)  # type: ignore[typeddict-item]
        yield "end", step_name, output
        step_name = route_react(state) if step_name == REACT_STEP else None


__all__ = [
    "TextToSQLPayload",
    "AgentState",
    "create_steps",
    "get_question_for_processing",
    "route_react",
    "run_steps",
]
'''


def _stub_modules() -> dict[str, types.ModuleType]:
    stubs: dict[str, types.ModuleType] = {}

    def pkg(name: str) -> types.ModuleType:
        mod = types.ModuleType(name)
        stubs[name] = mod
        return mod

    pkg("auto_ontology")
    pkg("auto_ontology.retrieval")
    pkg("auto_ontology.retrieval.text_to_sql")
    pkg("auto_ontology.retrieval.text_to_sql.agents")
    pkg("auto_ontology.retrieval.text_to_sql.react")

    state_mod = pkg("auto_ontology.retrieval.text_to_sql.state")
    state_mod.TextToSQLPayload = dict
    state_mod.AgentState = dict
    state_mod.get_question_for_processing = lambda state: state.get(
        "initial_question", ""
    )

    response_mod = pkg("auto_ontology.retrieval.text_to_sql.agents.response")
    response_mod.ResponseAgent = type("ResponseAgent", (), {})

    unconstructable_mod = pkg(
        "auto_ontology.retrieval.text_to_sql.agents.sql_unconstructable"
    )
    unconstructable_mod.SQLUnconstructableAgent = type(
        "SQLUnconstructableAgent", (), {}
    )

    base_mod = pkg("auto_ontology.retrieval.text_to_sql.base")
    base_mod.agent_wrapper = lambda agent: agent

    react_agent_mod = pkg("auto_ontology.retrieval.text_to_sql.react.agent")
    react_agent_mod.STEP_NAME = "react_sql_agent"
    react_agent_mod.ReactSQLAgent = type("ReactSQLAgent", (), {})

    return stubs


def _load_pipeline_module(*, apply_patch: bool) -> types.ModuleType:
    with tempfile.TemporaryDirectory() as tmpdir:
        target = Path(tmpdir) / "pipeline.py"
        target.write_text(
            _build_v130_pipeline_fixture(), encoding="utf-8", newline="\n"
        )

        if apply_patch:
            dry = subprocess.run(
                ["patch", "-p1", "--dry-run", "-i", str(PATCH_PATH)],
                cwd=tmpdir,
                capture_output=True,
                text=True,
                check=False,
            )
            if dry.returncode != 0:
                raise AssertionError(
                    f"patch --dry-run failed: {dry.stdout}\n{dry.stderr}"
                )

            applied = subprocess.run(
                ["patch", "-p1", "-i", str(PATCH_PATH)],
                cwd=tmpdir,
                capture_output=True,
                text=True,
                check=False,
            )
            if applied.returncode != 0:
                raise AssertionError(
                    f"patch failed: {applied.stdout}\n{applied.stderr}"
                )

        mod_name = "patched_pipeline" if apply_patch else "unpatched_pipeline"
        spec = importlib.util.spec_from_file_location(mod_name, target)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, _stub_modules()):
            spec.loader.exec_module(module)
        return module


def _simulate_stream(pipeline_mod: types.ModuleType, steps: dict) -> list[dict]:
    """Mirror v1.3.0 stream_agent_response() error vs result framing around run_steps()."""
    state: dict = {"path_state": {}}
    events: list[dict] = []
    last_step: str | None = None
    try:
        for phase, step_name, step_output in pipeline_mod.run_steps(state, steps):
            last_step = step_name
            events.append({"type": "step", "phase": phase, "node": step_name})
            if (
                phase == "end"
                and isinstance(step_output, dict)
                and "path_state" in step_output
            ):
                state["path_state"].update(step_output["path_state"])
        events.append(
            {"type": "result", "answer": state["path_state"].get("final_response")}
        )
    except Exception as exc:  # noqa: BLE001 - mirrors upstream stream_agent_response
        events.append(
            {
                "type": "error",
                "message": f"Agent failed after {last_step or 'start'}: {exc}",
                "node": last_step,
                "error_type": type(exc).__name__,
            }
        )
    return events


class ModelErrorPropagationPatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.unpatched = _load_pipeline_module(apply_patch=False)
        cls.patched = _load_pipeline_module(apply_patch=True)

    def test_patch_file_uses_lf_line_endings_only(self) -> None:
        self.assertNotIn(b"\r\n", PATCH_PATH.read_bytes())

    def test_unpatched_v130_silently_masks_model_error_as_unconstructable_result(
        self,
    ) -> None:
        steps = {
            "react_sql_agent": lambda state: {
                "decision": "unconstructable",
                "path_state": {
                    **state.get("path_state", {}),
                    "react_end_reason": "model_error",
                    "unconstructable_explanation": "I couldn't write a query that answers this question.",
                },
            },
            "unconstructable_sql_response": lambda state: {
                "path_state": {
                    **state.get("path_state", {}),
                    "final_response": {
                        "response": state["path_state"]["unconstructable_explanation"],
                        "sql_code": "",
                        "sql_response_from_db": None,
                    },
                }
            },
        }
        events = _simulate_stream(self.unpatched, steps)
        self.assertEqual(events[-1]["type"], "result")
        self.assertEqual(events[-1]["answer"]["sql_code"], "")

    def test_patched_model_error_emits_stream_error_and_skips_unconstructable_fallback(
        self,
    ) -> None:
        unconstructable_called = False

        def fail_if_called(_state: dict) -> dict:
            nonlocal unconstructable_called
            unconstructable_called = True
            return {}

        steps = {
            "react_sql_agent": lambda state: {
                "decision": "unconstructable",
                "path_state": {
                    **state.get("path_state", {}),
                    "react_end_reason": "model_error",
                    "react_trajectory": [
                        {
                            "role": "error",
                            "content": "ConnectionError: ECONNREFUSED flamingo.flamingo.svc.cluster.local",
                        }
                    ],
                },
            },
            "unconstructable_sql_response": fail_if_called,
        }

        events = _simulate_stream(self.patched, steps)
        self.assertFalse(unconstructable_called)
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["node"], "react_sql_agent")
        self.assertEqual(events[-1]["error_type"], "UpstreamModelError")
        self.assertIn("model_error", events[-1]["message"])
        self.assertNotIn("flamingo.flamingo.svc.cluster.local", events[-1]["message"])
        self.assertNotIn("result", [event["type"] for event in events])

    def test_non_model_error_refusals_and_answers_keep_existing_routing(self) -> None:
        self.assertEqual(
            self.patched.route_react(
                {
                    "decision": "unconstructable",
                    "path_state": {"react_end_reason": "budget_exhausted"},
                }
            ),
            "unconstructable_sql_response",
        )
        self.assertEqual(
            self.patched.route_react(
                {
                    "decision": "unconstructable",
                    "path_state": {"react_end_reason": "no_submission"},
                }
            ),
            "unconstructable_sql_response",
        )
        self.assertEqual(
            self.patched.route_react(
                {"decision": "unconstructable", "path_state": None}
            ),
            "unconstructable_sql_response",
        )
        self.assertEqual(
            self.patched.route_react(
                {
                    "decision": "valid_sql",
                    "path_state": {"react_end_reason": "model_error"},
                }
            ),
            "format_and_respond",
        )
        self.assertIsNone(
            self.patched.route_react(
                {
                    "decision": "information_answer",
                    "path_state": {"react_end_reason": "model_error"},
                }
            )
        )
        self.assertIsNone(
            self.patched.route_react(
                {
                    "decision": "predicted",
                    "path_state": {"react_end_reason": "model_error"},
                }
            )
        )
        with self.assertRaises(self.patched.UpstreamModelError):
            self.patched.route_react(
                {
                    "decision": "unconstructable",
                    "path_state": {"react_end_reason": "model_error"},
                }
            )

    def test_kustomize_manifests_wire_model_error_patch_after_sql_routing(self) -> None:
        kustomization = KUSTOMIZATION_PATH.read_text(encoding="utf-8")
        deployment_patch = DEPLOYMENT_PATCH_PATH.read_text(encoding="utf-8")
        self.assertIn("- model-error-propagation.patch", kustomization)
        sql_idx = deployment_patch.index("patch -p1 -i /config/sql-routing.patch")
        model_err_idx = deployment_patch.index(
            "patch -p1 -i /config/model-error-propagation.patch"
        )
        self.assertGreater(model_err_idx, sql_idx)


if __name__ == "__main__":
    unittest.main()
