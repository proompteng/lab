from __future__ import annotations

import io
import json
import math
import os
import re
import subprocess
import sys
import tarfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

STARTER_DIR = Path(__file__).resolve().parent
MANIFEST_PATH = STARTER_DIR / ".orx" / "k8s.yaml"
VERIFY_SCRIPT = STARTER_DIR / "verify_gpu.py"

sys.path.insert(0, str(STARTER_DIR))
import verify_gpu  # noqa: E402

DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
DIGEST_IMAGE_RE = re.compile(
    r"^[a-z0-9][a-z0-9.:-]*(?:/[a-z0-9][a-z0-9._-]*)+(?::[a-zA-Z0-9_.-]+)?@sha256:[0-9a-f]{64}$"
)


def _load_manifest() -> dict:
    docs = list(yaml.safe_load_all(MANIFEST_PATH.read_text(encoding="utf-8")))
    assert len(docs) == 1
    assert isinstance(docs[0], dict)
    return docs[0]


def test_openresearch_k8s_contract() -> None:
    doc = _load_manifest()
    assert doc["apiVersion"] == "batch/v1"
    assert doc["kind"] == "Job"

    metadata = doc["metadata"]
    assert "{{ORX_RUN}}" in metadata["name"]
    assert "namespace" not in metadata
    assert "generateName" not in metadata
    rendered_name = metadata["name"].replace("{{ORX_RUN}}", "0123456789")
    assert DNS_LABEL_RE.fullmatch(rendered_name), rendered_name

    spec = doc["spec"]
    assert spec["completions"] == 1
    assert spec["parallelism"] == 1
    assert spec.get("completionMode") != "Indexed"
    assert spec["backoffLimit"] == 0
    assert spec["ttlSecondsAfterFinished"] == 3600
    assert "activeDeadlineSeconds" not in spec

    pod_spec = spec["template"]["spec"]
    assert pod_spec["restartPolicy"] == "Never"
    containers = pod_spec["containers"]
    assert len(containers) == 1

    container = containers[0]
    assert container["name"] == "run"
    assert container["command"] == ["bash", "-c", 'eval "$ORX_SCRIPT"']
    assert "args" not in container
    assert container["command"][-1].strip() not in {"$ORX_SCRIPT", "${ORX_SCRIPT}"}


def test_psa_restricted_and_no_cluster_auth() -> None:
    pod_spec = _load_manifest()["spec"]["template"]["spec"]
    assert pod_spec["automountServiceAccountToken"] is False
    assert pod_spec["enableServiceLinks"] is False
    assert "serviceAccountName" not in pod_spec
    assert "serviceAccount" not in pod_spec

    pod_sc = pod_spec["securityContext"]
    assert pod_sc["runAsNonRoot"] is True
    assert pod_sc["runAsUser"] == 65532
    assert pod_sc["runAsGroup"] == 65532
    assert pod_sc["fsGroup"] == 65532
    assert pod_sc["seccompProfile"] == {"type": "RuntimeDefault"}

    container = pod_spec["containers"][0]
    assert "envFrom" not in container
    assert container["workingDir"] == "/workspace"

    c_sc = container["securityContext"]
    assert c_sc["allowPrivilegeEscalation"] is False
    assert c_sc["readOnlyRootFilesystem"] is True
    assert c_sc["runAsNonRoot"] is True
    assert c_sc["runAsUser"] == 65532
    assert c_sc["runAsGroup"] == 65532
    assert c_sc["seccompProfile"] == {"type": "RuntimeDefault"}
    assert c_sc["capabilities"] == {"drop": ["ALL"]}

    mounts = {m["mountPath"]: m["name"] for m in container["volumeMounts"]}
    volumes = {v["name"]: v for v in pod_spec["volumes"]}
    for path in ("/tmp", "/workspace", "/dev/shm"):
        assert path in mounts
        vol = volumes[mounts[path]]
        assert set(vol) == {"name", "emptyDir"}


def test_turin_blackwell_gpu_placement_and_pinned_image() -> None:
    pod_spec = _load_manifest()["spec"]["template"]["spec"]
    assert pod_spec["runtimeClassName"] == "nvidia"
    assert pod_spec["nodeSelector"] == {
        "kubernetes.io/arch": "amd64",
        "kubernetes.io/hostname": "turin",
        "nvidia.com/gpu.present": "true",
        "nvidia.com/gpu.family": "blackwell",
    }
    toleration_keys = {
        (t["key"], t["operator"], t["effect"]) for t in pod_spec["tolerations"]
    }
    assert toleration_keys == {
        ("node-role.kubernetes.io/control-plane", "Exists", "NoSchedule"),
        ("nvidia.com/gpu", "Exists", "NoSchedule"),
    }

    container = pod_spec["containers"][0]
    assert DIGEST_IMAGE_RE.fullmatch(container["image"]), container["image"]
    assert container["resources"]["requests"]["nvidia.com/gpu"] == "1"
    assert container["resources"]["limits"]["nvidia.com/gpu"] == "1"


def test_kubectl_client_dry_run() -> None:
    rendered = MANIFEST_PATH.read_text(encoding="utf-8").replace(
        "{{ORX_RUN}}", "0123456789"
    )
    proc = subprocess.run(
        [
            "kubectl",
            "create",
            "--dry-run=client",
            "-n",
            "orx-test",
            "-f",
            "-",
            "-o",
            "json",
        ],
        input=rendered,
        text=True,
        capture_output=True,
        check=True,
    )
    parsed = json.loads(proc.stdout)
    assert parsed["kind"] == "Job"
    assert parsed["metadata"]["name"] == "orx-gpu-0123456789"
    assert parsed["metadata"]["namespace"] == "orx-test"


def test_orx_script_staging_flow(tmp_path: Path) -> None:
    container = _load_manifest()["spec"]["template"]["spec"]["containers"][0]
    workdir = tmp_path / "workspace"
    workdir.mkdir()
    archive_dir = tmp_path / "orx-source"
    archive_path = archive_dir / "source.tar"
    ready_path = archive_dir / "source.tar.ready"

    script = (
        f"set -eo pipefail; mkdir -p \"$(dirname -- '{archive_path}')\"; "
        f"while [ ! -f '{ready_path}' ]; do sleep 0.05; done; "
        f"mkdir -p repo; tar -xf '{archive_path}' -C repo; cd repo\n"
        "cat marker.txt"
    )

    def stage_archive() -> None:
        time.sleep(0.1)
        archive_dir.mkdir(parents=True, exist_ok=True)
        part_path = archive_dir / "source.tar.part"
        with tarfile.open(part_path, "w") as tf:
            data = b"staged-ok\n"
            info = tarfile.TarInfo(name="marker.txt")
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        part_path.rename(archive_path)
        ready_path.touch()

    writer = threading.Thread(target=stage_archive)
    writer.start()
    try:
        env = {**os.environ, "ORX_SCRIPT": script}
        proc = subprocess.run(
            container["command"],
            cwd=workdir,
            env=env,
            text=True,
            capture_output=True,
            timeout=10,
            check=True,
        )
    finally:
        writer.join(timeout=5)

    assert proc.stdout == "staged-ok\n"


class _FakeTensor:
    def __init__(self, values: list[list[float]]) -> None:
        self.values = values

    def double(self) -> _FakeTensor:
        return self

    def float(self) -> _FakeTensor:
        return self

    def to(self, _device: str) -> _FakeTensor:
        return _FakeTensor([row[:] for row in self.values])

    def cpu(self) -> _FakeTensor:
        return self

    def __matmul__(self, other: _FakeTensor) -> _FakeTensor:
        rows = len(self.values)
        cols = len(other.values[0])
        inner = len(other.values)
        out = []
        for i in range(rows):
            row = []
            for j in range(cols):
                row.append(
                    sum(self.values[i][k] * other.values[k][j] for k in range(inner))
                )
            out.append(row)
        return _FakeTensor(out)

    def __sub__(self, other: _FakeTensor) -> _FakeTensor:
        return _FakeTensor(
            [
                [a - b for a, b in zip(r1, r2)]
                for r1, r2 in zip(self.values, other.values)
            ]
        )

    def abs(self) -> _FakeTensor:
        return _FakeTensor([[abs(x) for x in row] for row in self.values])

    def max(self) -> _FakeScalar:
        return _FakeScalar(max(x for row in self.values for x in row))

    def sum(self) -> _FakeScalar:
        return _FakeScalar(sum(x for row in self.values for x in row))


class _FakeScalar:
    def __init__(self, value: float) -> None:
        self._value = value

    def item(self) -> float:
        return self._value


class _FakeGenerator:
    def __init__(self, device: str = "cpu") -> None:
        self.device = device
        self.seed = 0

    def manual_seed(self, seed: int) -> _FakeGenerator:
        self.seed = seed
        return self


def _fake_torch(*, cuda_available: bool, gpu_bias: float = 0.0) -> SimpleNamespace:
    call_counter = {"n": 0}

    def randn(shape: tuple[int, int], generator: _FakeGenerator, dtype: str) -> _FakeTensor:
        assert generator.device == "cpu"
        assert dtype == "float32"
        call_counter["n"] += 1
        offset = float(call_counter["n"])
        rows, cols = shape
        return _FakeTensor(
            [[(i + 1) * 0.25 + (j + 1) * 0.5 + offset for j in range(cols)] for i in range(rows)]
        )

    def matmul(a: _FakeTensor, b: _FakeTensor) -> _FakeTensor:
        out = a @ b
        if gpu_bias != 0.0:
            out = _FakeTensor([[x + gpu_bias for x in row] for row in out.values])
        return out

    matmul_backend = SimpleNamespace(allow_tf32=True)
    cuda = SimpleNamespace(
        is_available=lambda: cuda_available,
        device_count=lambda: 1 if cuda_available else 0,
        current_device=lambda: 0,
        get_device_properties=lambda _idx: SimpleNamespace(
            major=12, minor=0, total_memory=97887 * 1024 * 1024
        ),
        get_device_name=lambda _idx: "NVIDIA RTX PRO 6000 Blackwell Max-Q",
        synchronize=lambda _idx: None,
    )
    return SimpleNamespace(
        __version__="2.9.1+cu128",
        float32="float32",
        version=SimpleNamespace(cuda="12.8"),
        backends=SimpleNamespace(cuda=SimpleNamespace(matmul=matmul_backend)),
        cuda=cuda,
        Generator=_FakeGenerator,
        randn=randn,
        matmul=matmul,
    )


def test_verify_gpu_refuses_cpu_fallback() -> None:
    fake = _fake_torch(cuda_available=False)
    with pytest.raises(RuntimeError, match="refusing CPU fallback"):
        verify_gpu.verify_with_torch(fake, size=4)


def test_verify_gpu_returns_structured_report() -> None:
    fake = _fake_torch(cuda_available=True)
    report = verify_gpu.verify_with_torch(fake, size=4, seed=42, tolerance=1e-6)
    assert report["status"] == "ok"
    assert report["torch_version"] == "2.9.1+cu128"
    assert report["cuda_version"] == "12.8"
    assert report["device"]["compute_capability"] == "12.0"
    assert report["device"]["name"] == "NVIDIA RTX PRO 6000 Blackwell Max-Q"
    assert report["check"]["operation"] == "fp32_matmul_4x4"
    assert report["check"]["seed"] == 42
    assert report["check"]["passed"] is True
    assert report["check"]["max_abs_error"] == 0.0
    assert math.isfinite(report["check"]["output_checksum"])
    assert fake.backends.cuda.matmul.allow_tf32 is False


def test_verify_gpu_fails_on_corrupted_output() -> None:
    fake = _fake_torch(cuda_available=True, gpu_bias=1.0)
    with pytest.raises(AssertionError, match="exceeds tolerance"):
        verify_gpu.verify_with_torch(fake, size=4, tolerance=1e-4)


def test_verify_gpu_cli_fails_without_torch_or_cuda() -> None:
    proc = subprocess.run(
        [sys.executable, str(VERIFY_SCRIPT)],
        text=True,
        capture_output=True,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        check=False,
    )
    assert proc.returncode != 0
    assert "ModuleNotFoundError" in proc.stderr or "CUDA device is required" in proc.stderr
