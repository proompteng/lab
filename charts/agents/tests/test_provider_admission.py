import json
import subprocess
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
CHART = ROOT / "charts" / "agents"
WEBHOOK_NAME = "agents-provider-admission"


def render_chart(values: dict | None = None, *extra_args: str) -> list[dict]:
    cmd = ["helm", "template", "agents", str(CHART), "--namespace", "agents", *extra_args]
    stdin_text = None
    if values is not None:
        cmd.extend(["-f", "-"])
        stdin_text = json.dumps(values)
    result = subprocess.run(cmd, input=stdin_text, text=True, capture_output=True, check=False)
    if result.returncode != 0:
        raise AssertionError(result.stderr)
    return [doc for doc in yaml.safe_load_all(result.stdout) if doc]


class ProviderAdmissionChartTest(unittest.TestCase):
    def test_graceful_shutdown_and_fail_closed_webhook_policy(self):
        docs = render_chart(
            {
                "providerAuthorization": {
                    "enabled": True,
                    "webhook": {
                        "enabled": True,
                        "certManagerInjectCaFrom": "agents/agents-provider-admission-tls",
                        "namespaces": ["agents"],
                    },
                },
            }
        )
        deployment = next(
            doc
            for doc in docs
            if doc.get("kind") == "Deployment" and doc.get("metadata", {}).get("name") == WEBHOOK_NAME
        )
        pod_spec = deployment["spec"]["template"]["spec"]
        self.assertEqual(pod_spec["terminationGracePeriodSeconds"], 30)

        container = next(
            entry for entry in pod_spec["containers"] if entry.get("name") == "provider-admission"
        )
        self.assertEqual(
            container["lifecycle"]["preStop"]["exec"]["command"],
            ["bun", "-e", "await Bun.sleep(5000)"],
        )
        self.assertTrue(container["securityContext"]["readOnlyRootFilesystem"])

        webhook_config = next(
            doc for doc in docs if doc.get("kind") == "ValidatingWebhookConfiguration"
        )
        self.assertEqual(webhook_config["webhooks"][0]["failurePolicy"], "Fail")
