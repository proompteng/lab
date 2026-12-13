import json

import pytest

from bayn_research.harness.turin_gpu_job import turin_gpu_job

JOB = dict(
    name="bayn-study",
    namespace="research-test",
    image="example.invalid/bayn/study@sha256:" + "a" * 64,
    study_module="study.score",
)


def test_bounded_gpu_template():
    job = json.loads(json.dumps(turin_gpu_job(**JOB)))
    assert job["apiVersion"] == "batch/v1" and job["kind"] == "Job"
    spec = job["spec"]
    assert spec["activeDeadlineSeconds"] == 1800 and spec["ttlSecondsAfterFinished"] == 600
    assert spec["parallelism"] == spec["completions"] == 1 and spec["backoffLimit"] == 0
    pod = spec["template"]["spec"]
    assert pod["runtimeClassName"] == "nvidia" and pod["nodeSelector"]["kubernetes.io/hostname"] == "turin"
    assert not pod["automountServiceAccountToken"] and pod["restartPolicy"] == "Never"
    (container,) = pod["containers"]
    assert container["command"] == ["python", "-m", "study.score"] and container["args"] == ["--device", "cuda"]
    assert container["resources"]["limits"] == container["resources"]["requests"]
    assert container["resources"]["limits"]["nvidia.com/gpu"] == "1"
    assert not container["securityContext"]["allowPrivilegeEscalation"]
    assert "envFrom" not in container
    assert set(pod["volumes"][0]) == {"name", "emptyDir"}


@pytest.mark.parametrize(
    "changes",
    [
        {"name": "not valid"},
        {"namespace": "../bayn"},
        {"image": "test:latest"},
        {"study_module": "x;exit 0"},
        {"deadline_seconds": 0},
        {"deadline_seconds": 3601},
        {"deadline_seconds": True},
    ],
)
def test_no_unbounded_or_unpinned_job(changes):
    with pytest.raises(ValueError):
        turin_gpu_job(**{**JOB, **changes})
