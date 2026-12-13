"""Render a bounded, offline Turin study Job. This module cannot submit it."""

from __future__ import annotations

import re
from typing import Any

_LABEL = re.compile(r"[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")
_IMAGE = re.compile(r"[a-z0-9][a-z0-9.:-]*(?:/[a-z0-9][a-z0-9._-]*)+@sha256:[0-9a-f]{64}")


def turin_gpu_job(
    *,
    namespace: str,
    name: str,
    image: str,
    study_module: str,
    deadline_seconds: int = 1800,
) -> dict[str, Any]:
    """Use a reviewed digest with the study and inputs staged. No tokens, cluster client or shell."""
    if not _LABEL.fullmatch(namespace) or not _LABEL.fullmatch(name):
        raise ValueError("expected namespace and Job DNS labels")
    if not _IMAGE.fullmatch(image) or not re.fullmatch(r"[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*", study_module):
        raise ValueError("require a digest-pinned image and a Python module")
    if type(deadline_seconds) is not int or not 1 <= deadline_seconds <= 3600:
        raise ValueError("deadline must be 1..3600 seconds")
    resources = {"cpu": "4", "memory": "16Gi", "ephemeral-storage": "8Gi", "nvidia.com/gpu": "1"}
    pod = {
        "runtimeClassName": "nvidia",
        "nodeSelector": {
            "kubernetes.io/hostname": "turin",
            "kubernetes.io/arch": "amd64",
            "nvidia.com/gpu.present": "true",
        },
        "tolerations": [
            {"key": key, "operator": "Exists", "effect": "NoSchedule"}
            for key in ("node-role.kubernetes.io/control-plane", "nvidia.com/gpu")
        ],
        "restartPolicy": "Never",
        "automountServiceAccountToken": False,
        "enableServiceLinks": False,
        "securityContext": {"runAsNonRoot": True, "runAsUser": 10001, "seccompProfile": {"type": "RuntimeDefault"}},
        "volumes": [{"name": "scratch", "emptyDir": {"sizeLimit": "6Gi"}}],
        "containers": [
            {
                "name": "study",
                "image": image,
                "command": ["python", "-m", study_module],
                "args": ["--device", "cuda"],
                "env": [{"name": "HOME", "value": "/tmp"}, {"name": "PYTHONDONTWRITEBYTECODE", "value": "1"}],
                "resources": {"requests": resources.copy(), "limits": resources},
                "securityContext": {
                    "allowPrivilegeEscalation": False,
                    "readOnlyRootFilesystem": True,
                    "capabilities": {"drop": ["ALL"]},
                },
                "volumeMounts": [{"name": "scratch", "mountPath": "/tmp"}],
            }
        ],
    }
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {"namespace": namespace, "name": name},
        "spec": {
            "parallelism": 1,
            "completions": 1,
            "backoffLimit": 0,
            "activeDeadlineSeconds": deadline_seconds,
            "ttlSecondsAfterFinished": 600,
            "template": {"spec": pod},
        },
    }
